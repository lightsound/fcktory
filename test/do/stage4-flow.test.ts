import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Result, Stream } from "effect";
import { describe, expect, it, vi } from "vitest";
import { diffRecipes, renderWorkflowMermaid, renderWorkflowSteps } from "../../src/cli/do-flow.ts";
import { AgentsLookup } from "../../src/do/agents.ts";
import {
  ai,
  implement,
  investigate,
  check,
  review,
  rounds,
  testFirst,
  tests,
  workflow,
  type Recipe,
} from "../../src/do/kit.ts";
import { PathsChecker } from "../../src/do/paths/check.ts";
import { readDoPlan } from "../../src/do/plan-store.ts";
import { readWorkflowFile, resolveMacNodeMountDirs } from "../../src/do/read-workflow.ts";
import { decodeRecipe, recipeDigest, recipeProblems } from "../../src/do/recipe.ts";
import { decodeDoPlanRequest } from "../../src/do/request.ts";
import {
  decodeSettingsLayer,
  mergeDoSettings,
  type ResolvedDoSettings,
} from "../../src/do/settings.ts";
import {
  createWorkflowDraftId,
  listRegisteredWorkflows,
  readRegisteredWorkflow,
  readWorkflowDraft,
  registerWorkflowFromDraft,
  removeRegisteredWorkflow,
  saveWorkflowDraft,
  undoRegisteredWorkflow,
} from "../../src/do/workflow-store.ts";
import { childExit, childStdio, closeStdio } from "../../src/sandbox/process.ts";
import { SandboxDriver, type BoxExit, type BoxSpec } from "../../src/sandbox/types.ts";
import { asMac } from "../support/as-mac.ts";
import { invokeCli } from "../support/invoke-cli.ts";

// Read for a Linux box alone: a group that the files cannot be given to.
vi.mock("../../src/sandbox/linux/shared-group.ts", () => ({
  sharedGid: () => {
    throw new Error("EPERM: operation not permitted, chown");
  },
}));

asMac();

const CLAUDE_SONNET = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "default",
  model: "claude-sonnet-5-6",
  authProfile: "subscription",
  effort: "low",
} as const;

const DEVIN_BINDING = {
  vendor: "cognition",
  cli: "devin",
  accountId: "default",
  model: "devin-1",
  authProfile: "subscription",
} as const;

const DOCS_RECIPE: Recipe = workflow({
  name: "impl-with-docs",
  kind: "implement",
  description: "実装の後に文書も直す工程",
  steps: [
    testFirst(),
    rounds([
      implement(),
      ai({
        id: "docs",
        label: "文書更新",
        instructions: "実装の変更に合わせて README.md と docs/ を更新する。",
        access: "write",
      }),
      tests(),
      review(),
    ]),
  ],
});

const NO_TESTS_RECIPE: Recipe = workflow({
  name: "impl-no-tests",
  kind: "implement",
  description: "テストなしで実装と審査だけ行う工程",
  steps: [rounds([implement(), review()])],
});

const DEEP_INV_RECIPE: Recipe = workflow({
  name: "deep-investigate",
  kind: "investigate",
  description: "事前整理つきの調査工程",
  steps: [
    ai({
      id: "scope",
      label: "範囲の整理",
      instructions: "調べる対象を整理する。",
      access: "read",
    }),
    rounds([investigate(), check()]),
  ],
});

const withTempDir = async <A>(fn: (dir: string) => Promise<A> | A): Promise<A> => {
  const realTmp = realpathSync.native(tmpdir());
  const base = Buffer.byteLength(realTmp, "utf8") <= 40 ? realTmp : "/tmp";
  const dir = realpathSync.native(mkdtempSync(join(base, "f4c-")));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const initGitRepo = (dir: string, pkgTest?: string) => {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# test\n");
  if (pkgTest !== undefined) {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: pkgTest } }));
  }
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
};

const FAST_PATHS = Layer.succeed(PathsChecker, {
  check: () => Effect.succeed({ status: "ok", states: 12, merged: 5, seconds: 0.01 }),
});

/** Builds a fake SandboxDriver whose open() captures the BoxSpec + stdin marker and returns scripted stdout/stderr/exit. */
const fakeDriverLayer = (
  handler: (
    spec: BoxSpec,
    stdinText: string,
  ) => {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly exit?: BoxExit;
  },
  name: "mac-seatbelt" | "linux-bwrap" = "mac-seatbelt",
) => {
  const seenSpecs: Array<BoxSpec> = [];
  const layer = Layer.succeed(SandboxDriver, {
    name,
    capabilities: {
      memoryLimit: false,
      tasksLimit: false,
      reclaimsDetached: false,
      privateLoopback: false,
      syscallFilter: false,
      hidesHostServices: false,
      remapsPaths: false,
      freezesAll: false,
    },
    boxTools: { node: process.execPath, mcpBridge: "/unused/bridge.mjs" },
    sweep: () => Effect.succeed([]),
    open: (spec: BoxSpec) => {
      seenSpecs.push(spec);
      const chunks: Array<Uint8Array> = [];
      let resolved: ReturnType<typeof handler> | undefined;
      const run = () => {
        if (resolved === undefined) {
          resolved = handler(spec, Buffer.concat(chunks).toString("utf8"));
        }
        return resolved;
      };
      return Effect.succeed({
        writeStdin: (chunk: Uint8Array) =>
          Effect.sync(() => {
            chunks.push(chunk);
          }),
        closeStdin: Effect.sync(() => {
          run();
        }),
        stdout: Stream.suspend(() => {
          const text = run().stdout ?? "";
          return text === "" ? Stream.empty : Stream.make(Buffer.from(text, "utf8"));
        }),
        stderr: Stream.suspend(() => {
          const text = run().stderr ?? "";
          return text === "" ? Stream.empty : Stream.make(Buffer.from(text, "utf8"));
        }),
        exit: Effect.sync(() => run().exit ?? { code: 0, signal: null, reason: "exited" }),
        terminate: () => Effect.succeed({ code: null, signal: "SIGKILL", reason: "terminated" }),
        freeze: Effect.void,
        thaw: Effect.void,
        status: Effect.succeed("exited" as const),
      });
    },
  });
  return { layer, seenSpecs };
};

const invokeWith = (
  args: ReadonlyArray<string>,
  extraLayer: Layer.Layer<PathsChecker | SandboxDriver> = FAST_PATHS as Layer.Layer<
    PathsChecker | SandboxDriver
  >,
) => invokeCli(args).pipe(Effect.provide(extraLayer));

describe("stage 4-3: recipe agent validation (devin refused)", () => {
  it("refuses devin and api_key bindings in custom ai steps via recipeProblems and decodeRecipe", () => {
    const withDevin = workflow({
      name: "bad-devin",
      kind: "implement",
      description: "devin を使う工程",
      steps: [
        rounds([
          implement(),
          ai({
            id: "extra",
            label: "補助",
            instructions: "補助する",
            access: "read",
            agent: DEVIN_BINDING,
          }),
        ]),
      ],
    });
    expect(recipeProblems(withDevin).length).toBeGreaterThan(0);
    const decoded = Effect.runSync(Effect.result(decodeRecipe(withDevin)));
    expect(Result.isFailure(decoded)).toBe(true);

    const withApiKey = workflow({
      name: "bad-apikey",
      kind: "implement",
      description: "api_key を使う工程",
      steps: [
        rounds([
          implement(),
          ai({
            id: "extra",
            label: "補助",
            instructions: "補助する",
            access: "read",
            agent: { ...CLAUDE_SONNET, authProfile: "api_key" },
          }),
        ]),
      ],
    });
    expect(recipeProblems(withApiKey).length).toBeGreaterThan(0);
    expect(Result.isFailure(Effect.runSync(Effect.result(decodeRecipe(withApiKey))))).toBe(true);
  });
});

describe("stage 4-3: readWorkflowFile with mocked SandboxDriver", () => {
  it("passes read-only no-network 10s sandbox spec, decodes single marker line, and cleans up workdir", async () => {
    await withTempDir(async (dir) => {
      const tsFile = join(dir, "flow.ts");
      const srcText = "export default { dummy: true };\n";
      writeFileSync(tsFile, srcText, "utf8");

      const { layer, seenSpecs } = fakeDriverLayer((_spec, stdinText) => {
        const marker = stdinText.trim();
        return {
          stdout: `debug line\n${marker}${JSON.stringify(DOCS_RECIPE)}\n`,
        };
      });

      const res = await Effect.runPromise(readWorkflowFile(tsFile).pipe(Effect.provide(layer)));
      expect(res.recipe).toEqual(DOCS_RECIPE);
      expect(res.source).toBe(srcText);
      expect(res.digest).toBe(recipeDigest(DOCS_RECIPE));

      expect(seenSpecs).toHaveLength(1);
      const spec = seenSpecs[0]!;
      expect(spec.network).toEqual({ kind: "none" });
      expect(spec.limits.runtimeMaxSec).toBe(10);
      expect(spec.mounts.every((m) => m.mode === "ro")).toBe(true);
      expect(Object.keys(spec.env).sort()).toEqual(["HOME", "LANG", "PATH"]);
      // Disposable workdir must have been removed after readWorkflowFile returned.
      expect(existsSync(spec.cwd)).toBe(false);
    });
  });

  it("leaves no folder behind where the box's group cannot be given its files", async () => {
    await withTempDir(async (dir) => {
      const tsFile = join(dir, "flow.ts");
      writeFileSync(tsFile, "export default {};\n", "utf8");
      const made = join(dir, "tmp");
      mkdirSync(made);
      vi.stubEnv("TMPDIR", made);
      try {
        const { layer, seenSpecs } = fakeDriverLayer(() => ({}), "linux-bwrap");
        const read = readWorkflowFile(tsFile).pipe(Effect.provide(layer), Effect.flip);
        expect((await Effect.runPromise(read)).userMessage).toContain("EPERM");
        expect(seenSpecs).toEqual([]);
        expect(readdirSync(made)).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("refuses non-.ts, symlink, directory, >128 KiB, and non-UTF-8 input files before opening a box", async () => {
    await withTempDir(async (dir) => {
      const { layer, seenSpecs } = fakeDriverLayer(() => ({ stdout: "" }));

      const jsFile = join(dir, "flow.js");
      writeFileSync(jsFile, "export default {};\n");
      expect(
        Result.isFailure(
          await Effect.runPromise(
            Effect.result(readWorkflowFile(jsFile).pipe(Effect.provide(layer))),
          ),
        ),
      ).toBe(true);

      const goodTs = join(dir, "real.ts");
      writeFileSync(goodTs, "export default {};\n");
      const symTs = join(dir, "link.ts");
      symlinkSync(goodTs, symTs);
      expect(
        Result.isFailure(
          await Effect.runPromise(
            Effect.result(readWorkflowFile(symTs).pipe(Effect.provide(layer))),
          ),
        ),
      ).toBe(true);

      const dirTs = join(dir, "dir.ts");
      mkdirSync(dirTs);
      expect(
        Result.isFailure(
          await Effect.runPromise(
            Effect.result(readWorkflowFile(dirTs).pipe(Effect.provide(layer))),
          ),
        ),
      ).toBe(true);

      const bigTs = join(dir, "big.ts");
      writeFileSync(bigTs, "a".repeat(128 * 1024 + 1));
      expect(
        Result.isFailure(
          await Effect.runPromise(
            Effect.result(readWorkflowFile(bigTs).pipe(Effect.provide(layer))),
          ),
        ),
      ).toBe(true);

      const badUtf8 = join(dir, "bad.ts");
      writeFileSync(badUtf8, Buffer.from([0xff, 0xfe, 0xfd]));
      expect(
        Result.isFailure(
          await Effect.runPromise(
            Effect.result(readWorkflowFile(badUtf8).pipe(Effect.provide(layer))),
          ),
        ),
      ).toBe(true);

      expect(seenSpecs).toHaveLength(0);
    });
  });

  it("refuses 0 markers, 2 markers, >256 KiB payload, invalid JSON, bad schema, and redacts/sanitizes last 20 error lines", async () => {
    await withTempDir(async (dir) => {
      const tsFile = join(dir, "flow.ts");
      writeFileSync(tsFile, "export default {};\n");

      const cases: ReadonlyArray<{
        readonly name: string;
        readonly out: (marker: string) => { stdout?: string; stderr?: string; exit?: BoxExit };
        readonly assertMsg?: (msg: string) => void;
      }> = [
        { name: "0 marker lines", out: () => ({ stdout: "hello\n" }) },
        {
          name: "2 marker lines",
          out: (m) => ({
            stdout: `${m}${JSON.stringify(DOCS_RECIPE)}\n${m}${JSON.stringify(DOCS_RECIPE)}\n`,
          }),
        },
        {
          name: ">256 KiB marker payload",
          out: (m) => ({
            stdout: `${m}${"x".repeat(256 * 1024 + 10)}\n`,
          }),
        },
        { name: "invalid JSON", out: (m) => ({ stdout: `${m}{not-json\n` }) },
        {
          name: "unknown schema field",
          out: (m) => ({ stdout: `${m}${JSON.stringify({ ...DOCS_RECIPE, extra: 1 })}\n` }),
        },
        {
          name: "timeout",
          out: () => ({
            stderr: "looping forever\n",
            exit: { code: null, signal: "SIGKILL", reason: "timeout" },
          }),
          assertMsg: (msg) => expect(msg).toContain("時間切れ"),
        },
        {
          name: "non-zero exit with secret + hidden chars + >20 lines",
          out: () => ({
            stderr: [
              ...Array.from({ length: 25 }, (_, i) => `err-line-${i + 1}`),
              "leaked token: sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA \u202E\u001B[31mred",
            ].join("\n"),
            exit: { code: 1, signal: null, reason: "exited" },
          }),
          assertMsg: (msg) => {
            expect(msg).not.toContain("sk-ant-api03-AAAA");
            expect(msg).not.toContain("\u202E");
            expect(msg).not.toContain("\u001B");
            expect(msg).not.toContain("err-line-1\n");
            expect(msg).toContain("err-line-25");
          },
        },
      ];

      for (const tc of cases) {
        const { layer } = fakeDriverLayer((_spec, stdinText) => tc.out(stdinText.trim()));
        const res = await Effect.runPromise(
          Effect.result(readWorkflowFile(tsFile).pipe(Effect.provide(layer))),
        );
        expect(Result.isFailure(res), tc.name).toBe(true);
        if (Result.isFailure(res) && tc.assertMsg !== undefined) {
          tc.assertMsg(res.failure.userMessage ?? res.failure.message);
        }
      }
    });
  });
});

describe("stage 4-3: workflow-store (draft, register, overwrite, undo, tamper, symlinks, bad names)", () => {
  it("persists drafts and registered workflows with 0700/0600 perms, 1-gen previous, and undo", async () => {
    await withTempDir(async (home) => {
      const id1 = createWorkflowDraftId();
      const draftPath = Effect.runSync(
        saveWorkflowDraft(home, {
          version: 1,
          id: id1,
          createdAt: "2026-12-26T00:00:00.000Z",
          recipe: DOCS_RECIPE,
          source: "// v1\n",
          digest: recipeDigest(DOCS_RECIPE),
          pathsCheck: { status: "ok", states: 10, merged: 4, seconds: 0.1, shrinkNote: "ok" },
          warnings: [],
        }),
      );
      expect(statSync(join(home, "workflows")).mode & 0o777).toBe(0o700);
      expect(statSync(join(home, "workflows", "checks")).mode & 0o777).toBe(0o700);
      expect(statSync(draftPath).mode & 0o777).toBe(0o600);

      const loadedDraft = Effect.runSync(readWorkflowDraft(home, id1));
      expect(loadedDraft.recipe).toEqual(DOCS_RECIPE);

      // Register v1
      const reg1 = Effect.runSync(registerWorkflowFromDraft(home, id1));
      expect(reg1.overwritten).toBe(false);
      expect(reg1.record.previous).toBeUndefined();
      expect(statSync(join(home, "workflows", `${DOCS_RECIPE.name}.json`)).mode & 0o777).toBe(
        0o600,
      );

      // Register v2 (overwriting v1)
      const v2: Recipe = { ...DOCS_RECIPE, description: "v2 の説明" };
      const id2 = createWorkflowDraftId();
      Effect.runSync(
        saveWorkflowDraft(home, {
          version: 1,
          id: id2,
          createdAt: "2026-12-26T00:01:00.000Z",
          recipe: v2,
          source: "// v2\n",
          digest: recipeDigest(v2),
          pathsCheck: { status: "ok", states: 10, merged: 4, seconds: 0.1, shrinkNote: "ok" },
          warnings: [],
          existingDigest: recipeDigest(DOCS_RECIPE),
        }),
      );
      const reg2 = Effect.runSync(registerWorkflowFromDraft(home, id2));
      expect(reg2.overwritten).toBe(true);
      expect(reg2.record.recipe.description).toBe("v2 の説明");
      expect(reg2.record.previous?.recipe.description).toBe(DOCS_RECIPE.description);

      // Stale draft (existingDigest mismatch) is refused
      const staleId = createWorkflowDraftId();
      Effect.runSync(
        saveWorkflowDraft(home, {
          version: 1,
          id: staleId,
          createdAt: "2026-12-26T00:02:00.000Z",
          recipe: { ...DOCS_RECIPE, description: "stale" },
          source: "// stale\n",
          digest: recipeDigest({ ...DOCS_RECIPE, description: "stale" }),
          pathsCheck: { status: "ok", states: 10, merged: 4, seconds: 0.1, shrinkNote: "ok" },
          warnings: [],
          existingDigest: recipeDigest(DOCS_RECIPE), // old v1 digest, no longer current
        }),
      );
      expect(
        Result.isFailure(Effect.runSync(Effect.result(registerWorkflowFromDraft(home, staleId)))),
      ).toBe(true);

      // Undo restores v1 and clears previous; second undo fails
      const undone = Effect.runSync(undoRegisteredWorkflow(home, DOCS_RECIPE.name));
      expect(undone.recipe.description).toBe(DOCS_RECIPE.description);
      expect(undone.previous).toBeUndefined();
      expect(
        Result.isFailure(
          Effect.runSync(Effect.result(undoRegisteredWorkflow(home, DOCS_RECIPE.name))),
        ),
      ).toBe(true);

      expect(Effect.runSync(listRegisteredWorkflows(home)).map((w) => w.name)).toEqual([
        DOCS_RECIPE.name,
      ]);

      // Remove deletes it
      Effect.runSync(removeRegisteredWorkflow(home, DOCS_RECIPE.name));
      expect(Effect.runSync(listRegisteredWorkflows(home))).toEqual([]);
    });
  });

  it("refuses tampered registered/draft files, bad names (../), and symlinks", async () => {
    await withTempDir(async (home) => {
      const id = createWorkflowDraftId();
      const draftPath = Effect.runSync(
        saveWorkflowDraft(home, {
          version: 1,
          id,
          createdAt: "2026-12-26T00:00:00.000Z",
          recipe: DOCS_RECIPE,
          source: "// ok\n",
          digest: recipeDigest(DOCS_RECIPE),
          pathsCheck: { status: "ok", states: 10, merged: 4, seconds: 0.1, shrinkNote: "ok" },
          warnings: [],
        }),
      );
      Effect.runSync(registerWorkflowFromDraft(home, id));

      // Tamper registered recipe without updating digest
      const regFile = join(home, "workflows", `${DOCS_RECIPE.name}.json`);
      const regRaw = JSON.parse(readFileSync(regFile, "utf8")) as Record<string, unknown>;
      writeFileSync(
        regFile,
        JSON.stringify({
          ...regRaw,
          recipe: { ...DOCS_RECIPE, description: "勝手に書き換えた" },
        }),
      );
      const readTampered = Effect.runSync(
        Effect.result(readRegisteredWorkflow(home, DOCS_RECIPE.name)),
      );
      expect(Result.isFailure(readTampered)).toBe(true);
      if (Result.isFailure(readTampered)) {
        expect(readTampered.failure.userMessage).toContain("登録したときから変わっている");
      }

      // Tamper draft recipe without updating digest
      const draftRaw = JSON.parse(readFileSync(draftPath, "utf8")) as Record<string, unknown>;
      writeFileSync(
        draftPath,
        JSON.stringify({
          ...draftRaw,
          recipe: { ...DOCS_RECIPE, description: "下書き改ざん" },
        }),
      );
      expect(Result.isFailure(Effect.runSync(Effect.result(readWorkflowDraft(home, id))))).toBe(
        true,
      );

      // Invalid names refused
      for (const bad of ["../etc", "a/b", "implement", "investigate", "BadName", ".."]) {
        expect(
          Result.isFailure(Effect.runSync(Effect.result(readRegisteredWorkflow(home, bad)))),
          bad,
        ).toBe(true);
        expect(
          Result.isFailure(Effect.runSync(Effect.result(removeRegisteredWorkflow(home, bad)))),
          bad,
        ).toBe(true);
      }

      // Symlink file refused
      const target = join(home, "real.json");
      writeFileSync(target, "{}");
      const symReg = join(home, "workflows", "sym-flow.json");
      symlinkSync(target, symReg);
      expect(
        Result.isFailure(Effect.runSync(Effect.result(readRegisteredWorkflow(home, "sym-flow")))),
      ).toBe(true);
    });
  });
});

describe("stage 4-3: mermaid diagram sanitization & recipe diff", () => {
  it('renders valid flowchart TD and sanitizes dangerous labels ("], newline, -->)', () => {
    const { settings } = Effect.runSync(
      mergeDoSettings({
        repo: { tests: [{ id: "unit", command: ["node", "--test"] }] },
      }),
    );
    const trickyRecipe: Recipe = {
      ...DOCS_RECIPE,
      steps: [
        testFirst(),
        rounds([
          implement(),
          {
            step: "ai",
            id: "tricky",
            label: '確認"] --> evil\n改行あり',
            instructions: "確認する",
            access: "read",
            canReject: true,
          },
          tests(),
          review(),
        ]),
      ],
    };
    const diagram = renderWorkflowMermaid(trickyRecipe, settings);
    expect(diagram.startsWith("flowchart TD\n")).toBe(true);
    expect(diagram).toContain("書き換え可");
    expect(diagram).toContain("読み取り専用");
    expect(diagram).toContain("上限到達の確認");
    expect(diagram).toContain("完了の承認");
    // Dangerous characters inside label must never break node delimiters or inject arrows/newlines
    const trickyLine = diagram.split("\n").find((l) => l.includes("確認"));
    expect(trickyLine).toBeDefined();
    expect(trickyLine).not.toContain('確認"]');
    expect(trickyLine).not.toContain("-->");
    expect(trickyLine).toContain("改行あり");

    const stepsText = renderWorkflowSteps(trickyRecipe, settings);
    expect(stepsText).toContain("1.");
    expect(stepsText).toContain("claude-sonnet-5-6");
  });

  it("reports added, removed, and changed steps with before/after instructions", () => {
    const updated: Recipe = workflow({
      name: "impl-with-docs",
      kind: "implement",
      description: "実装の後に文書と確認を行う工程",
      steps: [
        rounds([
          implement(),
          ai({
            id: "docs",
            label: "文書更新",
            instructions: "新しい指示文: CHANGELOG.md も更新する。",
            access: "write",
          }),
          ai({
            id: "sec",
            label: "秘密の確認",
            instructions: "秘密が入っていないか確認する。",
            access: "read",
            canReject: true,
          }),
          tests(),
          review(),
        ]),
      ],
    });
    const diff = diffRecipes(DOCS_RECIPE, updated);
    expect(diff.changed).toBe(true);
    expect(diff.summary).toContain("消した手順");
    expect(diff.summary).toContain("足した手順");
    expect(diff.summary).toContain("変えた手順");
    expect(diff.summary).toContain("README.md と docs/");
    expect(diff.summary).toContain("CHANGELOG.md も更新する");
  });
});

describe("stage 5-3: `do flow check` by the AIs there are", () => {
  it("warns of an AI that cannot be used or is not listed, and still keeps the draft", async () => {
    await withTempDir(async (base) => {
      const agent = {
        ...CLAUDE_SONNET,
        vendor: "openai",
        cli: "codex",
        model: "gpt-0",
        fallback: { ...CLAUDE_SONNET, vendor: "google", cli: "agy", model: "gemini-helium" },
      } as const;
      const recipe = workflow({
        name: "named-ais",
        kind: "implement",
        description: "AI を書いた工程",
        steps: [rounds([implement({ agent, why: "書き換えが多いため" }), tests()])],
      });
      const { layer } = fakeDriverLayer((_spec, stdinText) => ({
        stdout: `${stdinText.trim()}${JSON.stringify(recipe)}\n`,
      }));
      const file = join(base, "w.ts");
      writeFileSync(file, "export default {};\n");
      const prevHome = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = join(base, "h");
      try {
        const res = await Effect.runPromise(
          invokeWith(["do", "flow", "check", file, "--json"], Layer.merge(FAST_PATHS, layer)).pipe(
            Effect.provideService(AgentsLookup, {
              look: () =>
                Effect.succeed({
                  claude: { cli: "claude", status: "available" },
                  codex: {
                    cli: "codex",
                    status: "available",
                    models: [{ model: "gpt-6-luna", efforts: ["low"] }],
                  },
                  agy: { cli: "agy", status: "unavailable", reason: "未設定", fix: "設定する" },
                }),
            }),
          ),
        );
        expect(res.ok).toBe(true);
        const out = JSON.parse(res.stdout) as {
          draftId: string;
          warnings: ReadonlyArray<string>;
          steps: ReadonlyArray<{ why?: string }>;
        };
        const warnings = out.warnings.join("\n");
        expect(warnings).toMatch(/実装: Codex \/ gpt-0.*一覧にありません/);
        expect(warnings).toMatch(/gemini-helium は使えません.*未設定.*設定する/);
        expect(out.steps[0]?.why).toBe("書き換えが多いため");
        const draft = Effect.runSync(readWorkflowDraft(join(base, "h"), out.draftId));
        expect(draft.warnings.join("\n")).not.toContain("gemini-helium");
      } finally {
        if (prevHome === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prevHome;
      }
    });
  });
});

describe("stage 4-3: CLI `fcktory do flow` and `do settings` / `do plan` integration", () => {
  it("runs check -> add (confirmed guard) -> list -> show -> undo -> remove and works outside a git repo", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const nonRepo = join(base, "outside");
      mkdirSync(nonRepo, { recursive: true });
      const tsFile = join(base, "impl-with-docs.ts");
      const tsContent = 'import { workflow } from "./fcktory.ts";\nexport default {};\n';
      writeFileSync(tsFile, tsContent);

      const { layer: driverLayer } = fakeDriverLayer((_spec, stdinText) => ({
        stdout: `${stdinText.trim()}${JSON.stringify(DOCS_RECIPE)}\n`,
      }));
      const testLayer = Layer.merge(FAST_PATHS, driverLayer);

      const prevHome = process.env.FCKTORY_HOME;
      const prevCwd = process.cwd();
      process.env.FCKTORY_HOME = home;
      process.chdir(nonRepo);
      try {
        // check outside git repo uses global settings and does not register
        const checked = await Effect.runPromise(
          invokeWith(["do", "flow", "check", tsFile, "--json"], testLayer),
        );
        expect(checked.ok).toBe(true);
        const checkJson = JSON.parse(checked.stdout) as {
          draftId: string;
          diagram: string;
          steps: string;
          warnings: ReadonlyArray<string>;
          pathsCheck: { status: string; states: number };
        };
        expect(checkJson.draftId).toMatch(/^wf-/);
        expect(checkJson.diagram).toContain("flowchart TD");
        expect(checkJson.pathsCheck.status).toBe("ok");
        expect(existsSync(join(home, "workflows", `${DOCS_RECIPE.name}.json`))).toBe(false);

        // add without --confirmed refused
        const addNoConfirm = await Effect.runPromise(
          invokeWith(["do", "flow", "add", checkJson.draftId], testLayer),
        );
        expect(addNoConfirm.ok).toBe(false);

        // Delete original TS file before add --confirmed to prove add checks draft recipe, not TS!
        rmSync(tsFile);
        const added = await Effect.runPromise(
          invokeWith(["do", "flow", "add", checkJson.draftId, "--confirmed", "--json"], testLayer),
        );
        expect(added.ok).toBe(true);
        expect(JSON.parse(added.stdout).name).toBe(DOCS_RECIPE.name);

        // list includes built-ins + registered
        const listed = await Effect.runPromise(
          invokeWith(["do", "flow", "list", "--json"], testLayer),
        );
        expect(listed.ok).toBe(true);
        const listJson = JSON.parse(listed.stdout) as {
          workflows: ReadonlyArray<{ name: string; kind: string; builtIn: boolean }>;
        };
        expect(listJson.workflows.map((w) => w.name)).toEqual([
          "implement",
          "investigate",
          "checks",
          "impl-with-docs",
        ]);

        // show works for both built-in and registered
        const shownReg = await Effect.runPromise(
          invokeWith(["do", "flow", "show", "impl-with-docs", "--json"], testLayer),
        );
        expect(shownReg.ok).toBe(true);
        const shownRegJson = JSON.parse(shownReg.stdout) as {
          diagram: string;
          steps: string;
          source: string;
        };
        expect(shownRegJson.diagram).toContain("flowchart TD");
        expect(shownRegJson.source).toBe(tsContent);

        const shownBuiltIn = await Effect.runPromise(
          invokeWith(["do", "flow", "show", "implement", "--json"], testLayer),
        );
        expect(shownBuiltIn.ok).toBe(true);
        expect(JSON.parse(shownBuiltIn.stdout).source).toContain("workflow(");

        // overwrite v2 -> undo without --confirmed refused -> undo --confirmed restores v1
        const v2File = join(base, "impl-with-docs-v2.ts");
        writeFileSync(v2File, "// v2\n");
        const v2Recipe: Recipe = { ...DOCS_RECIPE, description: "v2 の説明" };
        const { layer: v2Driver } = fakeDriverLayer((_spec, stdinText) => ({
          stdout: `${stdinText.trim()}${JSON.stringify(v2Recipe)}\n`,
        }));
        const v2Layer = Layer.merge(FAST_PATHS, v2Driver);
        const checkedV2 = await Effect.runPromise(
          invokeWith(["do", "flow", "check", v2File, "--json"], v2Layer),
        );
        expect(checkedV2.ok).toBe(true);
        const v2DraftId = JSON.parse(checkedV2.stdout).draftId as string;
        expect(
          (
            await Effect.runPromise(
              invokeWith(["do", "flow", "add", v2DraftId, "--confirmed", "--json"], v2Layer),
            )
          ).ok,
        ).toBe(true);
        expect(
          (await Effect.runPromise(invokeWith(["do", "flow", "undo", "impl-with-docs"], testLayer)))
            .ok,
        ).toBe(false);
        const undone = await Effect.runPromise(
          invokeWith(["do", "flow", "undo", "impl-with-docs", "--confirmed", "--json"], testLayer),
        );
        expect(undone.ok).toBe(true);
        expect(JSON.parse(undone.stdout).digest).toBe(recipeDigest(DOCS_RECIPE));

        // remove without --confirmed refused; with --confirmed removes
        expect(
          (
            await Effect.runPromise(
              invokeWith(["do", "flow", "remove", "impl-with-docs"], testLayer),
            )
          ).ok,
        ).toBe(false);
        expect(
          (
            await Effect.runPromise(
              invokeWith(
                ["do", "flow", "remove", "impl-with-docs", "--confirmed", "--json"],
                testLayer,
              ),
            )
          ).ok,
        ).toBe(true);
      } finally {
        process.chdir(prevCwd);
        if (prevHome === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prevHome;
      }
    });
  });

  it("supports defaultFlow across global/repo/override layers, exposes it in do settings, and resolves workflows in do plan", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const repo = join(base, "r");
      mkdirSync(repo, { recursive: true });
      initGitRepo(repo, "node --test nonexistent.mjs");

      // Merge precedence unit check
      const merged = Effect.runSync(
        mergeDoSettings({
          global: { defaultFlow: { implement: "impl-with-docs", investigate: "deep-investigate" } },
          repo: { defaultFlow: { implement: "impl-no-tests" } },
          override: { defaultFlow: { implement: "impl-with-docs" } },
        }),
      );
      expect(merged.settings.defaultFlow).toEqual({
        implement: "impl-with-docs",
        investigate: "deep-investigate",
      });
      expect(merged.sources.defaultFlow).toEqual({
        implement: "override",
        investigate: "global",
        checks: "default",
      });
      // Request decoder accepts custom flow names for plan input
      const planReq = Effect.runSync(
        decodeDoPlanRequest({
          request: "文書も直して",
          flow: "impl-with-docs",
          flowReason: "文書更新も含むため",
          criteria: ["動く"],
          start: { ask: false, reason: "明確" },
        }),
      );
      expect(planReq.flow).toBe("impl-with-docs");

      // Register custom workflows directly via store
      for (const r of [DOCS_RECIPE, NO_TESTS_RECIPE, DEEP_INV_RECIPE]) {
        const draftId = createWorkflowDraftId();
        Effect.runSync(
          saveWorkflowDraft(home, {
            version: 1,
            id: draftId,
            createdAt: "2026-12-26T00:00:00.000Z",
            recipe: r,
            source: `// ${r.name}\n`,
            digest: recipeDigest(r),
            pathsCheck: { status: "ok", states: 10, merged: 4, seconds: 0.1, shrinkNote: "ok" },
            warnings: [],
          }),
        );
        Effect.runSync(registerWorkflowFromDraft(home, draftId));
      }

      // Global defaultFlow
      writeFileSync(
        join(home, "settings.json"),
        JSON.stringify({ defaultFlow: { implement: "impl-with-docs" } }),
      );

      const prevHome = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        // do settings shows defaultFlow with layer source + registered workflow names
        const setText = await Effect.runPromise(invokeWith(["do", "settings", "--repo", repo]));
        expect(setText.ok).toBe(true);
        expect(setText.stdout).toContain("defaultFlow.implement: impl-with-docs [共通]");
        expect(setText.stdout).toContain("deep-investigate");
        expect(setText.stdout).toContain("impl-with-docs");

        const setJson = await Effect.runPromise(
          invokeWith(["do", "settings", "--repo", repo, "--json"]),
        );
        expect(setJson.ok).toBe(true);
        const parsedSet = JSON.parse(setJson.stdout) as {
          workflows: ReadonlyArray<string>;
          settings: ResolvedDoSettings;
        };
        expect(parsedSet.workflows).toEqual([
          "deep-investigate",
          "impl-no-tests",
          "impl-with-docs",
        ]);
        expect(parsedSet.settings.defaultFlow?.implement).toBe("impl-with-docs");

        // 1) Explicit registered name without tests step: skips test discovery, stores plan.workflow
        const noTestReqFile = join(base, "req-notests.json");
        writeFileSync(
          noTestReqFile,
          JSON.stringify({
            request: "軽く直す",
            flow: "impl-no-tests",
            flowReason: "テストなしの工程を明示",
            criteria: ["直る"],
            start: { ask: false, reason: "軽微" },
          }),
        );
        const planNoTests = await Effect.runPromise(
          invokeWith(["do", "plan", "--repo", repo, "--request", noTestReqFile, "--json"]),
        );
        expect(planNoTests.ok).toBe(true);
        const pNoTestsJson = JSON.parse(planNoTests.stdout) as {
          planId: string;
          testDiscovery?: unknown;
          summary: string;
          specSha256: string;
        };
        expect(pNoTestsJson.testDiscovery).toBeUndefined();
        expect(pNoTestsJson.summary).toContain("impl-no-tests");
        expect(pNoTestsJson.summary).toContain("テストなしの工程を明示");

        const savedNoTests = await Effect.runPromise(readDoPlan(home, pNoTestsJson.planId));
        expect(savedNoTests.request.flow).toBe("implement");
        expect(savedNoTests.workflow?.name).toBe("impl-no-tests");
        expect(savedNoTests.workflow?.digest).toBe(recipeDigest(NO_TESTS_RECIPE));

        // 2) flow: "implement" uses defaultFlow.implement (impl-with-docs)
        const defReqFile = join(base, "req-default.json");
        writeFileSync(
          defReqFile,
          JSON.stringify({
            request: "機能を足す",
            flow: "implement",
            flowReason: "通常の実装",
            criteria: ["動く"],
            start: { ask: false, reason: "明確" },
            overrides: { tests: undefined },
          }),
        );
        // Set empty tests in repo settings so test discovery doesn't try real sandbox
        const repoSettingsPath = JSON.parse(setJson.stdout).files.repo.path as string;
        mkdirSync(join(home, "repos"), { recursive: true });
        writeFileSync(repoSettingsPath, JSON.stringify({ visibility: "private", tests: [] }));
        writeFileSync(
          defReqFile,
          JSON.stringify({
            request: "機能を足す",
            flow: "implement",
            flowReason: "通常の実装",
            criteria: ["動く"],
            start: { ask: false, reason: "明確" },
          }),
        );
        const planDef = await Effect.runPromise(
          invokeWith(["do", "plan", "--repo", repo, "--request", defReqFile, "--json"]),
        );
        expect(planDef.ok).toBe(true);
        const pDefJson = JSON.parse(planDef.stdout) as { planId: string; specSha256: string };
        const savedDef = await Effect.runPromise(readDoPlan(home, pDefJson.planId));
        expect(savedDef.workflow?.name).toBe("impl-with-docs");

        // 2b) repo defaultFlow overrides global, and prompt override overrides repo
        writeFileSync(
          repoSettingsPath,
          JSON.stringify({
            visibility: "private",
            tests: [],
            defaultFlow: { implement: "impl-no-tests" },
          }),
        );
        const planRepoDef = await Effect.runPromise(
          invokeWith(["do", "plan", "--repo", repo, "--request", defReqFile, "--json"]),
        );
        expect(planRepoDef.ok).toBe(true);
        const savedRepoDef = await Effect.runPromise(
          readDoPlan(home, JSON.parse(planRepoDef.stdout).planId as string),
        );
        expect(savedRepoDef.workflow?.name).toBe("impl-no-tests");

        const overBuiltInFile = join(base, "req-over-builtin.json");
        writeFileSync(
          overBuiltInFile,
          JSON.stringify({
            request: "標準で実装する",
            flow: "implement",
            flowReason: "内蔵を使う",
            criteria: ["動く"],
            start: { ask: false, reason: "明確" },
            overrides: { defaultFlow: { implement: "implement" } },
          }),
        );
        const planOverBuiltIn = await Effect.runPromise(
          invokeWith(["do", "plan", "--repo", repo, "--request", overBuiltInFile, "--json"]),
        );
        expect(planOverBuiltIn.ok).toBe(true);
        const savedOverBuiltIn = await Effect.runPromise(
          readDoPlan(home, JSON.parse(planOverBuiltIn.stdout).planId as string),
        );
        expect(savedOverBuiltIn.workflow).toBeUndefined();

        // 3) Overwriting registered workflow after plan does NOT affect saved plan's spec
        const v2Draft = createWorkflowDraftId();
        const v2Recipe: Recipe = { ...DOCS_RECIPE, description: "更新後の説明" };
        Effect.runSync(
          saveWorkflowDraft(home, {
            version: 1,
            id: v2Draft,
            createdAt: "2026-12-26T00:05:00.000Z",
            recipe: v2Recipe,
            source: "// v2\n",
            digest: recipeDigest(v2Recipe),
            pathsCheck: { status: "ok", states: 10, merged: 4, seconds: 0.1, shrinkNote: "ok" },
            warnings: [],
            existingDigest: recipeDigest(DOCS_RECIPE),
          }),
        );
        Effect.runSync(registerWorkflowFromDraft(home, v2Draft));
        const reread = await Effect.runPromise(readDoPlan(home, pDefJson.planId));
        expect(reread.specSha256).toBe(pDefJson.specSha256);
        expect(reread.workflow?.recipe.description).toBe(DOCS_RECIPE.description);

        // 4) Unknown workflow name refused with list of registered workflows
        const badReqFile = join(base, "req-missing.json");
        writeFileSync(
          badReqFile,
          JSON.stringify({
            request: "やる",
            flow: "does-not-exist",
            flowReason: "テスト",
            criteria: ["ok"],
            start: { ask: false, reason: "ok" },
          }),
        );
        const missingRes = await Effect.runPromise(
          invokeWith(["do", "plan", "--repo", repo, "--request", badReqFile]),
        );
        expect(missingRes.ok).toBe(false);
        const missingErr =
          missingRes.error !== undefined && "userMessage" in missingRes.error
            ? String(missingRes.error.userMessage)
            : String(missingRes.error);
        expect(missingErr).toContain("impl-with-docs");

        // 5) Wrong kind in defaultFlow refused at plan time
        const wrongKindFile = join(base, "req-wrong-kind.json");
        writeFileSync(
          wrongKindFile,
          JSON.stringify({
            request: "実装する",
            flow: "implement",
            flowReason: "テスト",
            criteria: ["ok"],
            start: { ask: false, reason: "ok" },
            overrides: { defaultFlow: { implement: "deep-investigate" } },
          }),
        );
        const wrongKindRes = await Effect.runPromise(
          invokeWith(["do", "plan", "--repo", repo, "--request", wrongKindFile]),
        );
        expect(wrongKindRes.ok).toBe(false);
      } finally {
        if (prevHome === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prevHome;
      }
    });
  });

  it("refuses invalid defaultFlow names in settings layers", () => {
    expect(
      Result.isFailure(
        Effect.runSync(
          Effect.result(
            decodeSettingsLayer("global", { defaultFlow: { implement: "../evil" } }, "test"),
          ),
        ),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        Effect.runSync(
          Effect.result(decodeSettingsLayer("repo", { defaultFlow: { unknown: "x" } }, "test")),
        ),
      ),
    ).toBe(true);
  });

  it("executes READ_ENTRY_MJS + fcktory.ts with real Node for SKILL.md example and hostile exports", async () => {
    const realNodeDriverLayer = Layer.succeed(SandboxDriver, {
      name: "mac-seatbelt",
      capabilities: {
        memoryLimit: false,
        tasksLimit: false,
        reclaimsDetached: false,
        privateLoopback: false,
        syscallFilter: false,
        hidesHostServices: false,
        remapsPaths: false,
        freezesAll: false,
      },
      boxTools: { node: process.execPath, mcpBridge: "/unused/bridge.mjs" },
      sweep: () => Effect.succeed([]),
      open: (spec: BoxSpec) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const child = spawn(spec.argv[0], spec.argv.slice(1), {
              cwd: spec.cwd,
              env: spec.env,
              stdio: ["pipe", "pipe", "pipe"],
            });
            const stdio = childStdio(child);
            const exitPromise = childExit(child).then(({ code, signal }): BoxExit => ({
              code,
              signal,
              reason: signal ? "terminated" : "exited",
            }));
            return {
              child,
              box: {
                ...stdio,
                exit: Effect.promise(() => exitPromise),
                terminate: () =>
                  Effect.sync(() => {
                    child.kill("SIGKILL");
                    return { code: null, signal: "SIGKILL", reason: "terminated" as const };
                  }),
                freeze: Effect.void,
                thaw: Effect.void,
                status: Effect.succeed("running" as const),
              },
            };
          }),
          ({ child }) =>
            Effect.sync(() => {
              try {
                child.kill("SIGKILL");
              } catch {
                // Already exited.
              }
              closeStdio(child);
            }),
        ).pipe(Effect.map(({ box }) => box)),
    });

    await withTempDir(async (base) => {
      const skillPath = join(import.meta.dirname, "../../docs/skills/fcktory-do/SKILL.md");
      const skillText = readFileSync(skillPath, "utf8");
      const match = /([ \t]*)```ts\n([\s\S]*?)\n[ \t]*```/.exec(skillText);
      expect(match).not.toBeNull();
      const indent = match![1]!;
      const skillTs = match![2]!
        .split("\n")
        .map((line) =>
          indent.length > 0 && line.startsWith(indent) ? line.slice(indent.length) : line,
        )
        .join("\n");

      const home = join(base, "h");
      const skillFile = join(base, "skill.ts");
      writeFileSync(skillFile, `${skillTs}\n`);

      const prevHome = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        const res = await Effect.runPromise(
          invokeWith(
            ["do", "flow", "check", skillFile, "--json"],
            Layer.merge(FAST_PATHS, realNodeDriverLayer),
          ),
        );
        expect(res.ok).toBe(true);
        const parsed = JSON.parse(res.stdout) as { name: string; diagram: string };
        expect(parsed.name).toBe("impl-with-security");
        expect(parsed.diagram).toContain("flowchart TD");
      } finally {
        if (prevHome === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prevHome;
      }

      const badCases: ReadonlyArray<readonly [string, string]> = [
        ["syntax error", "export default { broken: ??? };"],
        ["missing default export", "export const x = 1;"],
        ["throwing getter", 'export default { get name() { throw new Error("boom"); } };'],
        [
          "hostile proxy",
          'export default new Proxy({}, { ownKeys() { throw new Error("proxy"); }, get() { throw new Error("proxy"); } });',
        ],
        [
          "huge nested object",
          'let o: Record<string, unknown> = { x: "a".repeat(1024) }; for (let i = 0; i < 400; i += 1) o = { next: o, pad: "b".repeat(1024) }; export default o;',
        ],
        [
          "fake marker line",
          'console.log("FCK_WF_00000000000000000000000000000000:" + JSON.stringify({ name: "spoof" })); export const nope = 1;',
        ],
      ];
      for (const [label, code] of badCases) {
        const file = join(base, `${label.replace(/[^a-z0-9]+/gi, "-")}.ts`);
        writeFileSync(file, code);
        const res = await Effect.runPromise(
          Effect.result(readWorkflowFile(file).pipe(Effect.provide(realNodeDriverLayer))),
        );
        expect(Result.isFailure(res), label).toBe(true);
      }
    });
  });
});

describe("stage 4-3 audit fixes: full owner visibility, built-in diff, inactive steps, synthetic test, sourceDigest, nodeMountDirs", () => {
  const baseSettings = (
    repo: Parameters<typeof mergeDoSettings>[0]["repo"] = {
      tests: [{ id: "unit", command: ["node", "--test"] }],
    },
  ) => Effect.runSync(mergeDoSettings({ repo })).settings;

  it("1. renders full custom step details in steps/diff and marks webSearch in Mermaid; every recipe field change alters steps or diff", () => {
    const settings = baseSettings({
      webSearch: true,
      tests: [{ id: "unit", command: ["node", "--test"] }],
    });
    const richAgent = {
      vendor: "anthropic" as const,
      cli: "claude" as const,
      accountId: "work-acct",
      model: "claude-opus-5-6",
      effort: "high",
      authProfile: "subscription" as const,
      zdrVerified: true,
      reservePercent: 25,
      fallback: {
        vendor: "openai" as const,
        cli: "codex" as const,
        accountId: "backup-acct",
        model: "gpt-6-luna",
        effort: "medium",
        authProfile: "subscription" as const,
      },
    };
    const recipe: Recipe = workflow({
      name: "rich-flow",
      kind: "implement",
      description: "詳細なカスタム工程",
      steps: [
        testFirst(),
        ai({
          id: "pre",
          label: "事前確認",
          instructions: "1行目の指示\n2行目の指示",
          access: "read",
          webSearch: false,
        }),
        rounds([
          implement(),
          ai({
            id: "docs",
            label: "文書更新",
            instructions: "README.md を更新\nCHANGELOG.md も確認",
            access: "write",
            agent: richAgent,
            minutes: 20,
          }),
          tests(),
          review(),
        ]),
      ],
    });

    const stepsText = renderWorkflowSteps(recipe, settings);
    // Full multiline instructions preserved with indentation
    expect(stepsText).toContain("1行目の指示\n");
    expect(stepsText).toContain("2行目の指示");
    expect(stepsText).toContain("README.md を更新\n");
    expect(stepsText).toContain("CHANGELOG.md も確認");
    // Access, canReject, effective webSearch, minutes (default 15 for read, explicit 20 for write)
    expect(stepsText).toContain("書き換え可");
    expect(stepsText).toContain("読み取り専用");
    expect(stepsText).toContain("差し戻し");
    expect(stepsText).toContain("15 分");
    expect(stepsText).toContain("20 分");
    expect(stepsText).toContain("標準の根拠の確認役と同じ");
    // Full AI details including non-default accountId, zdrVerified, reservePercent, fallback
    expect(stepsText).toContain("anthropic");
    expect(stepsText).toContain("claude");
    expect(stepsText).toContain("claude-opus-5-6");
    expect(stepsText).toContain("high");
    expect(stepsText).toContain("work-acct");
    expect(stepsText).toContain("zdrVerified");
    expect(stepsText).toContain("25");
    expect(stepsText).toContain("backup-acct");

    // Mermaid marks web-search-enabled steps and omits when webSearch=false
    const diagramWebOn = renderWorkflowMermaid(recipe, settings);
    const docsLine = diagramWebOn.split("\n").find((l) => l.includes("文書更新"));
    const preLine = diagramWebOn.split("\n").find((l) => l.includes("事前確認"));
    expect(docsLine).toContain("Web検索");
    expect(preLine).not.toContain("Web検索");

    const settingsWebOff = baseSettings({
      webSearch: false,
      tests: [{ id: "unit", command: ["node", "--test"] }],
    });
    const diagramWebOff = renderWorkflowMermaid(recipe, settingsWebOff);
    expect(diagramWebOff).not.toContain("Web検索");

    // Every single field of Recipe / AiStep / RoleBinding mutated one by one must change steps or diff!
    const baseRec: Recipe = workflow({
      name: "mut-test",
      kind: "implement",
      description: "元の説明",
      steps: [
        testFirst(),
        rounds([
          implement(),
          ai({
            id: "docs",
            label: "文書更新",
            instructions: "元の指示文",
            access: "read",
            agent: {
              vendor: "anthropic",
              cli: "claude",
              accountId: "default",
              model: "claude-sonnet-5-6",
              effort: "low",
              authProfile: "subscription",
            },
          }),
          tests(),
          review(),
        ]),
      ],
    });
    const baseStepsOut = renderWorkflowSteps(baseRec, settings);
    const withDocsPatch = (patch: Partial<Parameters<typeof ai>[0]>): Recipe => ({
      ...baseRec,
      steps: [
        testFirst(),
        rounds([
          implement(),
          ai({
            id: "docs",
            label: "文書更新",
            instructions: "元の指示文",
            access: "read",
            agent: {
              vendor: "anthropic",
              cli: "claude",
              accountId: "default",
              model: "claude-sonnet-5-6",
              effort: "low",
              authProfile: "subscription",
            },
            ...patch,
          }),
          tests(),
          review(),
        ]),
      ],
    });
    const baseAgent = {
      vendor: "anthropic" as const,
      cli: "claude" as const,
      accountId: "default",
      model: "claude-sonnet-5-6",
      effort: "low",
      authProfile: "subscription" as const,
    };

    const mutations: ReadonlyArray<readonly [string, Recipe]> = [
      ["description", { ...baseRec, description: "別の説明" }],
      [
        "kind",
        workflow({
          name: "mut-test",
          kind: "investigate",
          description: "元の説明",
          steps: [rounds([investigate(), check()])],
        }),
      ],
      ["step.id", withDocsPatch({ id: "docs2" })],
      ["step.label", withDocsPatch({ label: "別の名前" })],
      ["step.instructions", withDocsPatch({ instructions: "別の指示文" })],
      ["step.access", withDocsPatch({ access: "write" })],
      ["step.canReject", withDocsPatch({ canReject: true })],
      ["step.webSearch=false", withDocsPatch({ webSearch: false })],
      ["step.webSearch=true", withDocsPatch({ webSearch: true })],
      ["step.minutes=15 (explicit default)", withDocsPatch({ minutes: 15 })],
      ["step.minutes=25", withDocsPatch({ minutes: 25 })],
      ["step.agent=undefined", withDocsPatch({ agent: undefined })],
      ["agent.vendor", withDocsPatch({ agent: { ...baseAgent, vendor: "openai" } })],
      ["agent.cli", withDocsPatch({ agent: { ...baseAgent, cli: "codex" } })],
      ["agent.accountId", withDocsPatch({ agent: { ...baseAgent, accountId: "alt" } })],
      ["agent.model", withDocsPatch({ agent: { ...baseAgent, model: "claude-opus-5-6" } })],
      ["agent.effort", withDocsPatch({ agent: { ...baseAgent, effort: "high" } })],
      ["agent.effort=undefined", withDocsPatch({ agent: { ...baseAgent, effort: undefined } })],
      ["agent.authProfile", withDocsPatch({ agent: { ...baseAgent, authProfile: "api_key" } })],
      ["agent.zdrVerified", withDocsPatch({ agent: { ...baseAgent, zdrVerified: true } })],
      ["agent.reservePercent", withDocsPatch({ agent: { ...baseAgent, reservePercent: 15 } })],
      [
        "agent.fallback",
        withDocsPatch({
          agent: { ...baseAgent, fallback: { ...baseAgent, model: "gpt-6-luna" } },
        }),
      ],
      [
        "step order",
        {
          ...baseRec,
          steps: [
            testFirst(),
            rounds([
              implement(),
              tests(),
              ai({
                id: "docs",
                label: "文書更新",
                instructions: "元の指示文",
                access: "read",
                agent: baseAgent,
              }),
              review(),
            ]),
          ],
        },
      ],
      [
        "phase (beforeRounds vs rounds)",
        {
          ...baseRec,
          steps: [
            testFirst(),
            ai({
              id: "docs",
              label: "文書更新",
              instructions: "元の指示文",
              access: "read",
              agent: baseAgent,
            }),
            rounds([implement(), tests(), review()]),
          ],
        },
      ],
    ];

    for (const [field, mutated] of mutations) {
      const stepsOut = renderWorkflowSteps(mutated, settings);
      const diffOut = diffRecipes(baseRec, mutated);
      const changedInSteps = stepsOut !== baseStepsOut;
      const changedInDiff = diffOut.changed && diffOut.summary.length > 0;
      expect(changedInSteps || changedInDiff, `mutating ${field} must change steps or diff`).toBe(
        true,
      );
      if (field.startsWith("agent.")) {
        const keyName = field.slice("agent.".length).split("=")[0]!;
        expect(diffOut.summary, `diff must name changed agent field ${keyName}`).toContain(keyName);
      }
    }

    // Added custom step in diffRecipes includes full details (instructions, access, etc.)
    const diffAdded = diffRecipes(
      workflow({
        name: "mut-test",
        kind: "implement",
        description: "元の説明",
        steps: [testFirst(), rounds([implement(), tests(), review()])],
      }),
      recipe,
    );
    expect(diffAdded.summary).toContain("README.md を更新");
    expect(diffAdded.summary).toContain("CHANGELOG.md も確認");
    expect(diffAdded.summary).toContain("書き換え可");
    expect(diffAdded.summary).toContain("20 分");
    expect(diffAdded.summary).toContain("work-acct");
  });

  it("2. compares new workflow registration against same-kind built-in workflow", async () => {
    const diff = diffRecipes(undefined, DOCS_RECIPE);
    expect(diff.isNew).toBe(true);
    expect(diff.added.length).toBeGreaterThan(0);
    expect(diff.summary).toContain("標準の工程");
    expect(diff.summary).toContain("文書更新");
    expect(diff.summary).toContain("README.md と docs/");

    await withTempDir(async (base) => {
      const home = join(base, "h");
      const tsFile = join(base, "docs.ts");
      writeFileSync(tsFile, "export default {};\n");
      const { layer: driverLayer } = fakeDriverLayer((_spec, stdinText) => ({
        stdout: `${stdinText.trim()}${JSON.stringify(DOCS_RECIPE)}\n`,
      }));
      const prevHome = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        const res = await Effect.runPromise(
          invokeWith(["do", "flow", "check", tsFile], Layer.merge(FAST_PATHS, driverLayer)),
        );
        expect(res.ok).toBe(true);
        expect(res.stdout).toContain("【標準の工程との違い】");
        expect(res.stdout).toContain("文書更新");
      } finally {
        if (prevHome === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prevHome;
      }
    });
  });

  it("3. draws the tests a repo has not set yet, which the first plan looks for", () => {
    const { tests: _none, ...unset } = baseSettings({});
    expect(renderWorkflowMermaid(DOCS_RECIPE, unset)).toContain("テスト不合格 → やり直し");
    const steps = renderWorkflowSteps(DOCS_RECIPE, unset);
    expect(steps).toContain("最初の仕事のときに探す");
    expect(steps).not.toContain("今の設定では動かない");
  });

  it("3. marks inactive steps (0 tests, 0 reviewers, disabled testFirst) in Mermaid and steps without retry arrows", () => {
    const inactiveSettings = baseSettings({
      tests: [],
      testFirst: "never",
      agents: { review: [], verify: [] },
      confirm: { finish: "never" },
    });
    const diagram = renderWorkflowMermaid(DOCS_RECIPE, inactiveSettings);
    expect(diagram).toContain("テストを先に作る（今の設定では動かない）");
    expect(diagram).toContain("テスト（今の設定では動かない）");
    expect(diagram).toContain("審査（今の設定では動かない）");
    expect(diagram).not.toContain("テスト不合格");
    expect(diagram).not.toContain("審査不合格");
    expect(diagram).not.toContain("上限到達の確認");

    const stepsText = renderWorkflowSteps(DOCS_RECIPE, inactiveSettings);
    expect(stepsText).toContain("テストを先に作る（今の設定では動かない）");
    expect(stepsText).toContain("テスト（今の設定では動かない）");
    expect(stepsText).toContain("審査（今の設定では動かない）");
    expect(stepsText).not.toContain("不合格でやり直し");
  });

  it("4. injects 1 synthetic test in flow check and flow add when recipe has tests and settings have 0/unset tests, while do plan keeps real settings", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const repo = join(base, "repo");
      mkdirSync(repo, { recursive: true });
      initGitRepo(repo);
      // Repo has explicit empty tests: []
      const tsFile = join(base, "docs.ts");
      writeFileSync(tsFile, "export default {};\n");
      const { layer: driverLayer } = fakeDriverLayer((_spec, stdinText) => ({
        stdout: `${stdinText.trim()}${JSON.stringify(DOCS_RECIPE)}\n`,
      }));

      const seenChecks: Array<{
        readonly where: string;
        readonly testsCount: number;
      }> = [];
      let currentWhere = "check";
      const spyPaths = Layer.succeed(PathsChecker, {
        check: (_recipe, settings) => {
          seenChecks.push({ where: currentWhere, testsCount: (settings.tests ?? []).length });
          return Effect.succeed({ status: "ok", states: 12, merged: 5, seconds: 0.01 });
        },
      });
      const testLayer = Layer.merge(spyPaths, driverLayer);

      const prevHome = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        // 1) flow check (outside repo or with unset tests)
        currentWhere = "flow-check";
        const checkedText = await Effect.runPromise(
          invokeWith(["do", "flow", "check", tsFile], testLayer),
        );
        expect(checkedText.ok).toBe(true);
        expect(checkedText.stdout).toContain("仮のテスト");

        currentWhere = "flow-check-json";
        const checkedJson = await Effect.runPromise(
          invokeWith(["do", "flow", "check", tsFile, "--json"], testLayer),
        );
        expect(checkedJson.ok).toBe(true);
        const draftId = (JSON.parse(checkedJson.stdout) as { draftId: string }).draftId;

        // 2) flow add
        currentWhere = "flow-add";
        const added = await Effect.runPromise(
          invokeWith(["do", "flow", "add", draftId, "--confirmed", "--json"], testLayer),
        );
        expect(added.ok).toBe(true);

        // 3) do plan with real repo settings (tests: []) must NOT inject synthetic test
        const setRes = await Effect.runPromise(
          invokeWith(["do", "settings", "--repo", repo, "--json"], testLayer),
        );
        const repoSettingsPath = (
          JSON.parse(setRes.stdout) as { files: { repo: { path: string } } }
        ).files.repo.path;
        mkdirSync(join(home, "repos"), { recursive: true });
        writeFileSync(repoSettingsPath, JSON.stringify({ visibility: "private", tests: [] }));
        const reqFile = join(base, "req.json");
        writeFileSync(
          reqFile,
          JSON.stringify({
            request: "直す",
            flow: "impl-with-docs",
            flowReason: "テスト",
            criteria: ["直る"],
            start: { ask: false, reason: "小" },
          }),
        );
        currentWhere = "do-plan";
        const planned = await Effect.runPromise(
          invokeWith(["do", "plan", "--repo", repo, "--request", reqFile, "--json"], testLayer),
        );
        expect(planned.ok).toBe(true);

        expect(seenChecks).toEqual([
          { where: "flow-check", testsCount: 1 },
          { where: "flow-check-json", testsCount: 1 },
          { where: "flow-add", testsCount: 1 },
          { where: "do-plan", testsCount: 0 },
        ]);
      } finally {
        if (prevHome === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prevHome;
      }
    });
  });

  it("5. detects tampered source in draft, registered, and previous records, and flow show puts registered content before reference TS", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const id1 = createWorkflowDraftId();
      const draftPath = Effect.runSync(
        saveWorkflowDraft(home, {
          version: 1,
          id: id1,
          createdAt: "2026-12-26T00:00:00.000Z",
          recipe: DOCS_RECIPE,
          source: "// original v1\n",
          digest: recipeDigest(DOCS_RECIPE),
          pathsCheck: { status: "ok", states: 10, merged: 4, seconds: 0.1, shrinkNote: "ok" },
          warnings: [],
        }),
      );
      Effect.runSync(registerWorkflowFromDraft(home, id1));

      // Overwrite with v2 so `previous` exists
      const v2: Recipe = { ...DOCS_RECIPE, description: "v2" };
      const id2 = createWorkflowDraftId();
      Effect.runSync(
        saveWorkflowDraft(home, {
          version: 1,
          id: id2,
          createdAt: "2026-12-26T00:01:00.000Z",
          recipe: v2,
          source: "// original v2\n",
          digest: recipeDigest(v2),
          pathsCheck: { status: "ok", states: 10, merged: 4, seconds: 0.1, shrinkNote: "ok" },
          warnings: [],
          existingDigest: recipeDigest(DOCS_RECIPE),
        }),
      );
      Effect.runSync(registerWorkflowFromDraft(home, id2));

      // `flow show` text puts registered content (正本) BEFORE reference TS (参考)
      const prevHome = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        const shown = await Effect.runPromise(invokeWith(["do", "flow", "show", DOCS_RECIPE.name]));
        expect(shown.ok).toBe(true);
        const idxAuth = shown.stdout.indexOf("正本");
        const idxRef = shown.stdout.indexOf("参考");
        const idxSteps = shown.stdout.indexOf("文書更新");
        const idxSource = shown.stdout.indexOf("// original v2");
        expect(idxAuth).toBeGreaterThan(-1);
        expect(idxRef).toBeGreaterThan(idxAuth);
        expect(idxSteps).toBeGreaterThan(-1);
        expect(idxSource).toBeGreaterThan(idxSteps);
      } finally {
        if (prevHome === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prevHome;
      }

      // Tamper source in draft -> refused
      const draftJson = JSON.parse(readFileSync(draftPath, "utf8")) as Record<string, unknown>;
      writeFileSync(draftPath, JSON.stringify({ ...draftJson, source: "// TAMPERED DRAFT\n" }));
      expect(Result.isFailure(Effect.runSync(Effect.result(readWorkflowDraft(home, id1))))).toBe(
        true,
      );

      // Tamper source in registered -> refused
      const regFile = join(home, "workflows", `${DOCS_RECIPE.name}.json`);
      const regOrig = readFileSync(regFile, "utf8");
      const regJson = JSON.parse(regOrig) as Record<string, unknown>;
      writeFileSync(regFile, JSON.stringify({ ...regJson, source: "// TAMPERED REG\n" }));
      expect(
        Result.isFailure(
          Effect.runSync(Effect.result(readRegisteredWorkflow(home, DOCS_RECIPE.name))),
        ),
      ).toBe(true);

      // Tamper source in previous -> refused
      const prevObj = regJson.previous as Record<string, unknown>;
      writeFileSync(
        regFile,
        JSON.stringify({ ...regJson, previous: { ...prevObj, source: "// TAMPERED PREV\n" } }),
      );
      expect(
        Result.isFailure(
          Effect.runSync(Effect.result(readRegisteredWorkflow(home, DOCS_RECIPE.name))),
        ),
      ).toBe(true);

      // Missing sourceDigest on disk -> refused (no legacy format accepted)
      const { sourceDigest: _removedReg, ...regWithoutSourceDigest } = regJson;
      writeFileSync(regFile, JSON.stringify(regWithoutSourceDigest));
      expect(
        Result.isFailure(
          Effect.runSync(Effect.result(readRegisteredWorkflow(home, DOCS_RECIPE.name))),
        ),
      ).toBe(true);
      const { sourceDigest: _removedDraft, ...draftWithoutSourceDigest } = draftJson;
      writeFileSync(draftPath, JSON.stringify(draftWithoutSourceDigest));
      expect(Result.isFailure(Effect.runSync(Effect.result(readWorkflowDraft(home, id1))))).toBe(
        true,
      );
    });
  });

  it("6. refuses Mac nodeMountDirs when prefix is home, ancestor of home, or contains doHome, and narrows mounts to bin/lib", async () => {
    await withTempDir(async (dir) => {
      const tsFile = join(dir, "flow.ts");
      writeFileSync(tsFile, "export default {};\n");
      const fakeHome = join(dir, "user-home");
      const fakeDoHome = join(fakeHome, ".fcktory");
      mkdirSync(join(fakeHome, "bin"), { recursive: true });
      mkdirSync(join(fakeDoHome, "bin"), { recursive: true });
      mkdirSync(join(dir, "node-install", "bin"), { recursive: true });
      mkdirSync(join(dir, "node-install", "lib"), { recursive: true });
      mkdirSync(join(dir, "node-install", "secrets"), { recursive: true });

      const makeDriverWithNode = (nodeBin: string) => {
        const seenSpecs: Array<BoxSpec> = [];
        const layer = Layer.succeed(SandboxDriver, {
          name: "mac-seatbelt",
          capabilities: {
            memoryLimit: false,
            tasksLimit: false,
            reclaimsDetached: false,
            privateLoopback: false,
            syscallFilter: false,
            hidesHostServices: false,
            remapsPaths: false,
            freezesAll: false,
          },
          boxTools: { node: nodeBin, mcpBridge: "/unused/bridge.mjs" },
          sweep: () => Effect.succeed([]),
          open: (spec: BoxSpec) => {
            seenSpecs.push(spec);
            let stdinBuf = "";
            return Effect.succeed({
              writeStdin: (c: Uint8Array) =>
                Effect.sync(() => {
                  stdinBuf += Buffer.from(c).toString("utf8");
                }),
              closeStdin: Effect.void,
              stdout: Stream.suspend(() =>
                Stream.make(Buffer.from(`${stdinBuf.trim()}${JSON.stringify(DOCS_RECIPE)}\n`)),
              ),
              stderr: Stream.empty,
              exit: Effect.succeed({ code: 0, signal: null, reason: "exited" as const }),
              terminate: () =>
                Effect.succeed({ code: null, signal: "SIGKILL", reason: "terminated" as const }),
              freeze: Effect.void,
              thaw: Effect.void,
              status: Effect.succeed("exited" as const),
            });
          },
        });
        return { layer, seenSpecs };
      };

      const prevDoHome = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = fakeDoHome;
      try {
        // Node under a safe prefix mounts only bin and lib (not the parent prefix or sibling dirs)
        const safeNode = join(dir, "node-install", "bin", "node");
        const safe = makeDriverWithNode(safeNode);
        const safeRes = await Effect.runPromise(
          readWorkflowFile(tsFile).pipe(Effect.provide(safe.layer)),
        );
        expect(safeRes.recipe.name).toBe(DOCS_RECIPE.name);
        const mounted = safe.seenSpecs[0]!.mounts.map((m) => m.host);
        expect(mounted).toContain(join(dir, "node-install", "bin"));
        expect(mounted).toContain(join(dir, "node-install", "lib"));
        expect(mounted).not.toContain(join(dir, "node-install"));
        expect(mounted).not.toContain(join(dir, "node-install", "secrets"));

        // Node whose 2-levels-up prefix contains doHome must be refused before opening box
        const doHomeNode = join(fakeDoHome, "bin", "node");
        const badDoHome = makeDriverWithNode(doHomeNode);
        const badDoHomeRes = await Effect.runPromise(
          Effect.result(readWorkflowFile(tsFile).pipe(Effect.provide(badDoHome.layer))),
        );
        expect(Result.isFailure(badDoHomeRes)).toBe(true);
        expect(badDoHome.seenSpecs).toHaveLength(0);

        // Node whose 2-levels-up prefix is ancestor of doHome must be refused
        const ancestorNode = join(fakeHome, "bin", "node");
        const badAncestor = makeDriverWithNode(ancestorNode);
        const badAncestorRes = await Effect.runPromise(
          Effect.result(readWorkflowFile(tsFile).pipe(Effect.provide(badAncestor.layer))),
        );
        expect(Result.isFailure(badAncestorRes)).toBe(true);
        expect(badAncestor.seenSpecs).toHaveLength(0);
      } finally {
        if (prevDoHome === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prevDoHome;
      }
    });

    // Pure function unit tests covering home, ancestor of home, root, doHome, case-insensitivity,
    // general prefix narrowing (bin/lib only), and Homebrew.
    const allExist = () => true;
    expect(
      resolveMacNodeMountDirs({
        nodePath: "/Users/alice/bin/node",
        homeDir: "/Users/alice",
        doHome: "/Users/alice/.fcktory",
        exists: allExist,
      }).ok,
    ).toBe(false);
    expect(
      resolveMacNodeMountDirs({
        nodePath: "/users/ALICE/bin/node",
        homeDir: "/Users/alice",
        doHome: "/Users/alice/.fcktory",
        exists: allExist,
      }).ok,
    ).toBe(false);
    expect(
      resolveMacNodeMountDirs({
        nodePath: "/Users/bin/node",
        homeDir: "/Users/alice",
        doHome: "/Users/alice/.fcktory",
        exists: allExist,
      }).ok,
    ).toBe(false);
    expect(
      resolveMacNodeMountDirs({
        nodePath: "/bin/node",
        homeDir: "/Users/alice",
        doHome: "/Users/alice/.fcktory",
        exists: allExist,
      }).ok,
    ).toBe(false);
    expect(
      resolveMacNodeMountDirs({
        nodePath: "/opt/work/bin/node",
        homeDir: "/Users/alice",
        doHome: "/opt/work/.fcktory",
        exists: allExist,
      }).ok,
    ).toBe(false);
    expect(
      resolveMacNodeMountDirs({
        nodePath: "/Users/alice/.fcktory/bin/node",
        homeDir: "/Users/alice",
        doHome: "/Users/alice/.fcktory",
        exists: allExist,
      }).ok,
    ).toBe(false);

    const narrowed = resolveMacNodeMountDirs({
      nodePath: "/Users/alice/.vite-plus/js_runtime/node/26.15.1/bin/node",
      homeDir: "/Users/alice",
      doHome: "/Users/alice/.fcktory",
      exists: (p) => p.endsWith("/bin") || p.endsWith("/lib"),
    });
    expect(narrowed).toEqual({
      ok: true,
      dirs: [
        "/Users/alice/.vite-plus/js_runtime/node/26.15.1/bin",
        "/Users/alice/.vite-plus/js_runtime/node/26.15.1/lib",
      ],
    });

    const binOnly = resolveMacNodeMountDirs({
      nodePath: "/opt/node26/bin/node",
      homeDir: "/Users/alice",
      doHome: "/Users/alice/.fcktory",
      exists: (p) => p === "/opt/node26/bin",
    });
    expect(binOnly).toEqual({ ok: true, dirs: ["/opt/node26/bin"] });

    const brew = resolveMacNodeMountDirs({
      nodePath: "/opt/homebrew/Cellar/node/26.15.1/bin/node",
      homeDir: "/Users/alice",
      doHome: "/Users/alice/.fcktory",
      exists: (p) =>
        p === "/opt/homebrew/Cellar" ||
        p === "/opt/homebrew/opt" ||
        p === "/opt/homebrew/lib" ||
        p === "/opt/homebrew/etc" ||
        p === "/opt/homebrew/etc/openssl@3",
      listDir: () => ["openssl@3", "unrelated"],
    });
    expect(brew).toEqual({
      ok: true,
      dirs: [
        "/opt/homebrew/Cellar",
        "/opt/homebrew/opt",
        "/opt/homebrew/lib",
        "/opt/homebrew/etc/openssl@3",
      ],
    });
  });
});
