import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Effect, Exit, Layer } from "effect";
import { rulesText } from "../../src/run/repo-rules.ts";
import { startFromSpec } from "../../src/run/live-ship.ts";
import { readRunSpec } from "../../src/run/run-spec.ts";
import { readReplaySpec } from "../../src/spec/spec-parts.ts";
import { ToolRunner } from "../../src/engine/services.ts";
import { bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { sayText } from "../../src/surface/held.ts";

/* A run started from a spec, with a real store and real trees: what its AIs are told. */

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const EMPTY = { type: "object", properties: {}, required: [], additionalProperties: false };
const GATE = {
  _tag: "step",
  def: {
    kind: "gate",
    id: "human",
    label: "ok?",
    station: "control_tower",
    portJsonSchemas: { approve: EMPTY },
  },
};
const ai = (id: string) => ({
  _tag: "step",
  def: {
    kind: "ai",
    id,
    executorId: "fix",
    executorDigest: "fix-1",
    label: id,
    role: "@dev",
    station: "forge",
    workspace: "write_exclusive",
    inputJsonSchema: EMPTY,
    portJsonSchemas: { done: EMPTY },
    timeoutMs: 60_000,
  },
});
const by = (vendor: string, cli: string, model: string) => ({
  vendor,
  cli,
  model,
  accountId: "owner",
  authProfile: "subscription",
  effort: "low",
});
const CODEX = by("openai", "codex", "gpt-6-luna");
const AGY = by("google", "agy", "gemini-helium");
/** Two implementers of one instruction, then two reviewers and three verifiers, of three vendors. */
const SPEC = {
  flow: { _tag: "seq", steps: [ai("one"), ai("two"), { $review: true }, GATE] },
  cast: {
    "@dev": by("anthropic", "claude", "claude-haiku-5-5"),
    "@r1": CODEX,
    "@r2": AGY,
    "@v1": AGY,
    "@v2": CODEX,
  },
  policy: { visibility: "private" },
  repo: "repo",
  instructions: { fix: "Fix it." },
  review: {
    reviewers: [{ role: "@r1", focus: "keys" }, { role: "@r2" }],
    verify: { roles: [{ role: "@v1" }, { role: "@v2" }] },
  },
};

const world = (files: Readonly<Record<string, string>>, more: object = {}) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-rules-")));
  roots.push(root);
  const repo = join(root, "repo");
  for (const [path, text] of Object.entries({ "a.js": "1\n", ...files })) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  const spec = join(root, "spec.json");
  writeFileSync(spec, JSON.stringify({ ...SPEC, ...more }));
  return { root, repo, spec };
};

const dirsOf = (root: string) => {
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  return { db: join(state, "f.db"), trees: join(state, "trees.git"), scratch: join(state, "s") };
};

const start = async ({ root, spec }: ReturnType<typeof world>) => {
  const dirs = dirsOf(root);
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const started = yield* startFromSpec("r", yield* readRunSpec(spec), {
        dirs: dirs as never,
        platform: "mac",
      });
      const [first] = yield* readRunEvents("r", 0);
      if (first?.type !== "run.created") throw new Error("no run");
      return { ...started, told: first.data.instructions as Record<string, { template: string }> };
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.provideMerge(bellsLayer, storeLayer(dirs.db)),
          Layer.succeed(ToolRunner, {
            fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
          } as never),
        ),
      ),
    ),
  );
  return exit;
};
const started = async (w: ReturnType<typeof world>) => {
  const exit = await start(w);
  if (Exit.isFailure(exit)) throw new Error(JSON.stringify(exit.cause));
  return exit.value;
};
const refusal = async (w: ReturnType<typeof world>) => {
  const exit = await start(w);
  expect(Exit.isFailure(exit)).toBe(true);
  return JSON.stringify(exit);
};

describe("a run started from a spec", () => {
  it("tells every AI of both files once, whatever its role and vendor, as the base tree has them", async () => {
    const w = world({ "AGENTS.md": "No comments.\n", "CLAUDE.md": "@AGENTS.md\nUse tabs.\n" });
    const { told, rules } = await started(w);
    const text = rulesText([
      { path: "AGENTS.md", text: "No comments.\n" },
      { path: "CLAUDE.md", text: "Use tabs.\n" },
    ]);
    expect(Object.keys(told).length).toBeGreaterThanOrEqual(4);
    for (const { template } of Object.values(told)) {
      expect(template.endsWith(`\n\n${text}`)).toBe(true);
      expect(template.split("## The repository's rules")).toHaveLength(2);
    }
    expect(rules).toEqual({
      files: [
        { path: "AGENTS.md", bytes: 13 },
        { path: "CLAUDE.md", bytes: 10 },
      ],
      executors: Object.keys(told).length,
      notes: [],
    });
  });

  it("changes nothing where the repository has no rules, or the spec wants none", async () => {
    const none = await started(world({}));
    expect(none.told.fix!.template).toBe("Fix it.");
    const off = await started(world({ "AGENTS.md": "a" }, { rules: { files: [] } }));
    expect(off.told).toEqual(none.told);
    expect(off.rules.files).toEqual([]);
  });

  it("reads the files the spec names, and a tree given by its name", async () => {
    const w = world({ "AGENTS.md": "a", "docs/R.md": "deep" }, { rules: { files: ["docs/R.md"] } });
    const { told, baseTreeSha } = await started(w);
    expect(told.fix!.template).toContain("### `docs/R.md`");
    expect(told.fix!.template).not.toContain("### `AGENTS.md`");
    rmSync(w.repo, { recursive: true });
    writeFileSync(w.spec, JSON.stringify({ ...SPEC, repo: undefined, baseTreeSha }));
    // The trees stay; the runs go, so that the same id is free.
    for (const end of ["", "-wal", "-shm"]) rmSync(`${dirsOf(w.root).db}${end}`, { force: true });
    expect((await started(w)).told.fix!.template).toContain("### `AGENTS.md`");
  });

  it("refuses rules that .gitignore keeps out of the tree, unless the spec says which it wants", async () => {
    const files = { ".gitignore": "CLAUDE.md\n", "CLAUDE.md": "c", "AGENTS.md": "a" };
    expect(await refusal(world(files))).toMatch(/CLAUDE\.md is in the repository but not in/);
    // Tracked or not: the folder is taken as it is, whatever its own Git has.
    const tracked = world(files);
    const git = (...args: ReadonlyArray<string>) =>
      execFileSync("git", args, { cwd: tracked.repo });
    git("init", "-q");
    git("add", "-f", ".");
    expect(await refusal(tracked)).toMatch(/CLAUDE\.md is in the repository but not in/);
    const named = await started(world(files, { rules: { files: ["AGENTS.md"] } }));
    expect(named.rules.files).toEqual([{ path: "AGENTS.md", bytes: 1 }]);
  });

  it("takes agents.md for another file, on a Mac too", async () => {
    expect((await started(world({ "agents.md": "a" }))).rules.files).toEqual([]);
  });

  it("reads a CLAUDE.md that is a link to AGENTS.md once", async () => {
    const w = world({ "AGENTS.md": "a" });
    symlinkSync("AGENTS.md", join(w.repo, "CLAUDE.md"));
    expect((await started(w)).rules.files).toEqual([{ path: "AGENTS.md", bytes: 1 }]);
  });

  it("leaves no run behind when it refuses rules that are too long", async () => {
    const w = world({ "AGENTS.md": "x".repeat(128 * 1024 + 1) });
    expect(await refusal(w)).toMatch(/hold 131073 bytes/);
    writeFileSync(join(w.repo, "AGENTS.md"), "x".repeat(128 * 1024));
    // The same id is free still.
    expect((await started(w)).rules.files).toEqual([{ path: "AGENTS.md", bytes: 128 * 1024 }]);
  });
});

describe("the spec's rules", () => {
  const read = async (rules: unknown) => {
    const exit = await Effect.runPromiseExit(readRunSpec(world({}, { rules }).spec));
    return Exit.isSuccess(exit) ? exit.value.ruleFiles : JSON.stringify(exit);
  };

  it("are files, each a plain path and named once", async () => {
    expect(await read({ files: ["b.md", "a.md"] })).toEqual(["b.md", "a.md"]);
    expect(await read({ files: [] })).toEqual([]);
    for (const wrong of [
      {},
      [],
      { file: ["a.md"] },
      { files: ["a.md"], more: 1 },
      { files: ["./a.md"] },
      { files: ["a.md", "a.md"] },
      null,
    ])
      expect(await read(wrong), JSON.stringify(wrong)).toMatch(/rules are invalid/);
  });

  it("are the case's in a replay", async () => {
    const { spec } = world({});
    writeFileSync(spec, JSON.stringify({ cast: SPEC.cast, rules: { files: [] } }));
    expect(JSON.stringify(await Effect.runPromiseExit(readReplaySpec(spec)))).toMatch(
      /the spec has rules: a replay/,
    );
  });
});

describe("what is said of the rules", () => {
  const files = [{ path: "AGENTS.md", bytes: 12 }];

  it("names the files, how long they are and how many instructions have them", () => {
    expect(sayText({ event: "rules.read", files, executors: 3, notes: [] })).toBe(
      "決まり: AGENTS.md（12 バイト） を、AI の指示 3 種類すべてに足しました。",
    );
    expect(sayText({ event: "rules.read", files: [], executors: 3, notes: [] })).toBe(
      "決まり: AI に渡すリポジトリの決まりはありません。",
    );
    expect(sayText({ event: "rules.recorded" })).toMatch(/渡された rules は使いません/);
  });

  it("warns of a secret and of an import, each on a line of its own", () => {
    const notes = [
      { note: "secret", path: "AGENTS.md" },
      { note: "import", path: "AGENTS.md", names: ["a.md", "b\u001b.md"] },
    ];
    const lines = sayText({ event: "rules.read", files, executors: 1, notes }).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/^注意: AGENTS\.md に、秘密の鍵のような/);
    expect(lines[2]).toMatch(/a\.md、.* の中身は渡していません/);
    expect(lines[2]).not.toContain("\u001b");
  });
});
