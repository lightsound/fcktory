import { NodeServices } from "@effect/platform-node";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureRunToDirectory,
  verifyCaptureCase,
  verifyCaptureFile,
} from "../../src/capture/capture.ts";
import { canonicalJson } from "../../src/ir/dsl.ts";
import type { EventDraft } from "../../src/schema/types.ts";
import { append, bellsLayer } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { CREATED_DATA, created } from "../support/created.ts";

/*
 * What `fcktory replay` needs of a case besides what a regression needs (M4-4c-2): the usage
 * of the source run, the tree a human overruled, and the review settings it went by.
 */

let workDir = "";
beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "fck-material-"));
});
afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

const gitIn = (gitDir: string, args: ReadonlyArray<string>): string =>
  execFileSync("git", [`--git-dir=${gitDir}`, ...args], { encoding: "utf8" }).trim();

const ai = (id: string, role: string) => ({ kind: "ai", id, role, station: "implementation_bay" });
const GRAPH = {
  ...(CREATED_DATA.graph as object),
  nodes: { impl: ai("impl", "@implementer"), look: ai("look", "@reviewer") },
};
const start = (nodeId: string, execId: string, data: object = {}, scope: unknown = []) =>
  ({ type: "node.started", scope, nodeId, execId, data }) as EventDraft;
const used = (nodeId: string, tokens: number, costUsd = 0, scope: unknown = []) =>
  ({ type: "usage.reported", scope, nodeId, data: { tokens, costUsd } }) as EventDraft;
const ended = (nodeId: string, execId: string, scope: unknown = []) =>
  ({ type: "node.failed", scope, nodeId, execId, data: { failure: "crash" } }) as EventDraft;
const opened = (gateId: string, sourceTreeSha?: string) =>
  ({
    type: "gate.opened",
    scope: [],
    nodeId: gateId,
    data: { gateId, ...(sourceTreeSha === undefined ? {} : { sourceTreeSha }) },
  }) as EventDraft;
const resolved = (gateId: string, port: string) =>
  ({ type: "gate.resolved", scope: [], nodeId: gateId, data: { gateId, port } }) as EventDraft;
const STARTED = { type: "run.started", scope: [], data: {} } as EventDraft;
const FAILED = { type: "run.failed", scope: [], data: { failure: "crash" } } as EventDraft;

const capture = (
  events: ReadonlyArray<EventDraft>,
  options: {
    readonly treesDir?: string;
    readonly allowRaw?: boolean;
    readonly bundle?: boolean;
  } = {},
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* append("r1", events);
        return yield* captureRunToDirectory({
          runId: "r1",
          caseId: "case-1",
          outDir: join(workDir, "out"),
          bundle: options.bundle ?? options.treesDir !== undefined,
          ...options,
        });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            storeLayer(join(workDir, "factory.db"), "linux"),
            bellsLayer,
            NodeServices.layer,
          ),
        ),
      ),
    ),
  );

/** A tree store with one tree per content given: each a change of the first. */
const treesOf = async (...contents: ReadonlyArray<string | Buffer | { readonly file: string }>) => {
  const treesDir = join(workDir, "trees.git");
  const src = join(workDir, "src");
  mkdirSync(src);
  const trees = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* TreeStore;
        const made: Array<string> = [];
        for (const content of contents) {
          if (typeof content === "object" && "file" in content)
            writeFileSync(join(src, content.file), "x");
          else writeFileSync(join(src, "a.txt"), content);
          made.push(yield* store.snapshot(src, made[0] ?? EMPTY_TREE));
        }
        return made;
      }).pipe(Effect.provide(treeStoreLayer({ gitDir: treesDir, scratch: join(workDir, "s") }))),
    ),
  );
  return { treesDir, trees };
};

const envOf = (baseTreeSha: string) => ({ baseTreeSha, toolchainDigest: "t", depsDigest: "d" });
const wrote = (execId: string, treeSha: string): ReadonlyArray<EventDraft> =>
  [
    start("impl", execId),
    { type: "exec.sealing", scope: [], nodeId: "impl", execId, data: { port: "ok", output: {} } },
    { type: "exec.sealed", scope: [], nodeId: "impl", execId, data: { treeSha } },
    { type: "node.completed", scope: [], nodeId: "impl", execId, data: { port: "ok" } },
  ] as ReadonlyArray<EventDraft>;

const none = { starts: 0, tokens: 0, unknownTokens: 0, costUsd: 0, unknownCost: 0, switched: 0 };

describe("what a replay needs of a case (M4-4c-2)", () => {
  it("counts each start and its usage, up to the first gate and in all", async () => {
    const lap2 = [{ kind: "loop", node: "fix", iteration: 2, humanRound: 0 }];
    const { captureCase } = await capture([
      created({ graph: GRAPH }),
      STARTED,
      start("impl", "e1"),
      used("impl", 100, 0),
      used("impl", 200, 0.5),
      ended("impl", "e1"),
      start("look", "e2", {
        binding: {
          index: 1,
          vendor: "openai",
          model: "m",
          switched: {
            from: { index: 0, vendor: "anthropic", model: "m" },
            why: "rate_limited",
          },
        },
      }),
      used("look", 0, 0),
      ended("look", "e2"),
      opened("g1"),
      resolved("g1", "approve"),
      start("impl", "e3", {}, lap2),
      used("impl", 7, 0, lap2),
      ended("impl", "e3", lap2),
      FAILED,
    ]);
    expect(captureCase.usage).toEqual({
      gateReached: true,
      nodes: [
        {
          nodeId: "impl",
          role: "@implementer",
          untilGate: { ...none, starts: 1, tokens: 300, costUsd: 0.5 },
          whole: { ...none, starts: 2, tokens: 307, costUsd: 0.5, unknownCost: 1 },
        },
        {
          nodeId: "look",
          role: "@reviewer",
          // It reported 0, which is how a failed start says it does not know.
          untilGate: { ...none, starts: 1, unknownTokens: 1, unknownCost: 1, switched: 1 },
          whole: { ...none, starts: 1, unknownTokens: 1, unknownCost: 1, switched: 1 },
        },
      ],
    });
  });

  it("counts a start that reported nothing as unknown, and a shadow's as used", async () => {
    const shadow = [{ kind: "par", node: "p", branch: "s", shadow: true }];
    const { captureCase } = await capture([
      created({ graph: GRAPH }),
      STARTED,
      start("impl", "e1"),
      start("look", "e2", {}, shadow),
      used("look", 5, 0, shadow),
      FAILED,
    ]);
    expect(captureCase.usage?.gateReached).toBe(false);
    expect(captureCase.usage?.nodes.map(({ whole }) => whole)).toEqual([
      { ...none, starts: 1, unknownTokens: 1, unknownCost: 1 },
      { ...none, starts: 1, tokens: 5, unknownCost: 1 },
    ]);
  });

  it("tells the starts of two items of a map apart", async () => {
    const item = (key: string) => [{ kind: "map", node: "m", key }];
    const { captureCase } = await capture([
      created({ graph: GRAPH }),
      STARTED,
      start("look", "e1", {}, item("a")),
      start("look", "e2", {}, item("b")),
      used("look", 5, 0, item("a")),
      used("look", 6, 0, item("b")),
      FAILED,
    ]);
    expect(captureCase.usage?.nodes[1]?.whole).toEqual({
      ...none,
      starts: 2,
      tokens: 11,
      unknownCost: 2,
    });
  });

  it("keeps the review settings of the run, its secrets redacted", async () => {
    const secret = `ghp_${"a1".repeat(18)}`;
    const review = {
      v: 1,
      reviewers: [{ role: "@reviewer", focus: `look for ${secret}` }],
      verify: false,
      stopWhenUnchanged: 2,
    };
    const { captureCase } = await capture([
      created({ graph: GRAPH, review } as never),
      STARTED,
      FAILED,
    ]);
    expect(captureCase.review).toMatchObject({ v: 1, verify: false, stopWhenUnchanged: 2 });
    expect(captureCase.review?.reviewers[0]?.focus).toContain("look for ");
    expect(JSON.stringify(captureCase)).not.toContain(secret);
  });

  it("verifies the case of a run whose failure has a detail", async () => {
    const { captureCase } = await capture([
      created(),
      STARTED,
      {
        type: "run.failed",
        scope: [],
        data: {
          failure: "crash",
          cause: { nodeId: "impl", scope: [], why: "defect", detail: "the part broke" },
        },
      } as EventDraft,
    ]);
    const read = await Effect.runPromise(
      verifyCaptureCase(JSON.parse(JSON.stringify(captureCase))),
    );
    expect(read.observations.failureCause?.detail).toBe("the part broke");
  });

  it("counts no AI for a node that ended without one (M4-4c-2 audit N1)", async () => {
    const { captureCase } = await capture([
      created({ graph: GRAPH }),
      STARTED,
      { type: "node.started", scope: [], nodeId: "impl", data: {} } as EventDraft,
      { type: "node.completed", scope: [], nodeId: "impl", data: { port: "ok" } } as EventDraft,
      FAILED,
    ]);
    expect(captureCase.usage?.nodes[0]?.whole).toEqual(none);
  });

  it("bundles the tree of the first gate a human overruled, readable in another store", async () => {
    const { treesDir, trees } = await treesOf("base\n", "overruled\n", "second\n", "final\n");
    const [base, first, second, final] = trees as [string, string, string, string];
    const result = await capture(
      [
        created({ env: envOf(base) }),
        STARTED,
        ...wrote("e1", first),
        opened("g1", first),
        resolved("g1", "amend"),
        ...wrote("e2", second).map(
          (e) =>
            ({
              ...e,
              scope: [{ kind: "loop", node: "l", iteration: 2, humanRound: 0 }],
            }) as EventDraft,
        ),
        opened("g2", second),
        resolved("g2", "reject"),
        ...wrote("e3", final).map(
          (e) =>
            ({
              ...e,
              scope: [{ kind: "loop", node: "l", iteration: 3, humanRound: 0 }],
            }) as EventDraft,
        ),
        FAILED,
      ],
      { treesDir },
    );
    expect(result.warnings).toEqual([]);
    expect(result.captureCase.finalTreeSha).toBe(final);
    expect(result.captureCase.overruled).toEqual({ gateId: "g1", treeSha: first, bundled: true });
    expect(result.captureCase.pinRefs).toContainEqual({
      ref: "refs/fcktory/pins/case-1/3",
      treeSha: first,
    });
    expect(gitIn(treesDir, ["rev-parse", "refs/fcktory/pins/case-1/3"])).toBe(first);

    const other = join(workDir, "other.git");
    execFileSync("git", ["init", "--bare", "--quiet", "--object-format=sha1", other]);
    gitIn(other, ["fetch", "--quiet", result.bundlePath!, "refs/fcktory/captures/*:refs/x/*"]);
    expect(gitIn(other, ["rev-parse", "refs/x/case-1/overruled^{tree}"])).toBe(first);
    expect(gitIn(other, ["cat-file", "-p", `${first}:a.txt`])).toBe("overruled");
    // Only the trees asked for: the second gate's never leaves.
    expect(() => gitIn(other, ["cat-file", "-e", second])).toThrow();
    const verified = await Effect.runPromise(
      verifyCaptureFile(result.caseFile).pipe(Effect.provide(NodeServices.layer)),
    );
    expect(verified.bundleVerified).toBe(true);
  });

  it.each([false, true])(
    "keeps an overruled tree with a secret out of the bundle and says so (raw: %s)",
    async (allowRaw) => {
      const secret = `ghp_${"b2".repeat(18)}`;
      const { treesDir, trees } = await treesOf("base\n", `token ${secret}\n`, "final\n");
      const [base, first, final] = trees as [string, string, string];
      const result = await capture(
        [
          created({ env: envOf(base) }),
          STARTED,
          ...wrote("e1", first),
          opened("g1", first),
          resolved("g1", "pushback"),
          ...wrote("e2", final).map(
            (e) =>
              ({
                ...e,
                scope: [{ kind: "loop", node: "l", iteration: 2, humanRound: 0 }],
              }) as EventDraft,
          ),
          FAILED,
        ],
        { treesDir, allowRaw },
      );
      expect(result.captureCase.overruled).toEqual({
        gateId: "g1",
        treeSha: first,
        bundled: false,
      });
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("github-token");
      expect(result.warnings[0]).not.toContain(secret);
      const other = join(workDir, "other.git");
      execFileSync("git", ["init", "--bare", "--quiet", "--object-format=sha1", other]);
      gitIn(other, ["fetch", "--quiet", result.bundlePath!, "refs/fcktory/captures/*:refs/x/*"]);
      expect(() => gitIn(other, ["cat-file", "-e", first])).toThrow();
      expect(gitIn(other, ["rev-parse", "refs/x/case-1/final^{tree}"])).toBe(final);
    },
  );

  const turnedDown = async (content: string | Buffer | { readonly file: string }) => {
    const { treesDir, trees } = await treesOf("base\n", content, "final\n");
    const [base, first, final] = trees as [string, string, string];
    return capture(
      [
        created({ env: envOf(base) }),
        STARTED,
        ...wrote("e1", first),
        opened("g1", first),
        resolved("g1", "pushback"),
        ...wrote("e2", final).map(
          (e) =>
            ({
              ...e,
              scope: [{ kind: "loop", node: "l", iteration: 2, humanRound: 0 }],
            }) as EventDraft,
        ),
        FAILED,
      ],
      { treesDir, allowRaw: true },
    );
  };

  // One of each way to write a token no rule sees as it stands (M4-4c-2 audit S2).
  const TOKEN = `ghp_${"b2".repeat(18)}`;
  it.each<[string, string | Buffer | { readonly file: string }]>([
    ["in a file's name", { file: `${TOKEN.slice(0, 15)}\u200b${TOKEN.slice(15)}` }],
    ["UTF-16", Buffer.from(`a = ${TOKEN}\n`, "utf16le")],
    ["UTF-16, big end first", Buffer.from(`a = ${TOKEN}\n`, "utf16le").swap16()],
    ["split by a zero-width space", `a = ${TOKEN.slice(0, 15)}\u200b${TOKEN.slice(15)}\n`],
    [
      "after a word and a zero-width space",
      `word\u200b${TOKEN.slice(0, 9)}\u200b${TOKEN.slice(9)}`,
    ],
    ["an Anthropic key, split", `sk-ant-\u2060oat01-${"a1".repeat(20)}`],
    ["too long a line of hiding characters to search", "a\u0000".repeat(2 ** 20 + 1)],
    ["too much of it in all to search", `${"a\u0000".repeat(2 ** 19)}\n`.repeat(9)],
  ])("keeps it out when what hides is taken out: %s", async (_name, content) => {
    const result = await turnedDown(content);
    expect(result.captureCase.overruled?.bundled).toBe(false);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).not.toContain(TOKEN);
  });

  it("lets out a tree whose hiding characters hide nothing", async () => {
    const plain =
      "\ufeffconst a = 1;\r\n\tfamily: 👨\u200d👩;\nrisk-\u200bassessment-of-a-very-long-name-for-one-thing\n";
    const result = await turnedDown(plain);
    expect(result.captureCase.overruled?.bundled).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  it("captures a run whose overruled tree is gone, and says so", async () => {
    const { treesDir, trees } = await treesOf("base\n");
    const gone = "d".repeat(40);
    const result = await capture(
      [
        created({ env: envOf(trees[0]!) }),
        STARTED,
        opened("g1", gone),
        resolved("g1", "reject"),
        FAILED,
      ],
      { treesDir },
    );
    expect(result.captureCase.overruled).toEqual({ gateId: "g1", treeSha: gone, bundled: false });
    expect(result.warnings).toHaveLength(1);
  });

  it("marks an overruled tree unbundled when there is no bundle, and nothing for an approval", async () => {
    const { treesDir, trees } = await treesOf("base\n", "x\n");
    const events = (port: string) => [
      created({ env: envOf(trees[0]!) }),
      STARTED,
      opened("g1", trees[1]!),
      resolved("g1", port),
      FAILED,
    ];
    const result = await capture(events("amend"), { treesDir, bundle: false });
    expect(result.captureCase.overruled).toEqual({
      gateId: "g1",
      treeSha: trees[1],
      bundled: false,
    });
    rmSync(join(workDir, "out"), { recursive: true });
    rmSync(join(workDir, "factory.db"));
    const approved = await capture(events("approve"), { treesDir });
    expect(approved.captureCase.overruled).toBeUndefined();
  });
});

describe("the files a case brings (M4-4c-2 audit B2)", () => {
  /** A case beside a file that is none of its own, named as its bundle. */
  const naming = async (name: string) => {
    const { treesDir, trees } = await treesOf("base\n", "final\n");
    const { caseFile } = await capture(
      [created({ env: envOf(trees[0]!) }), STARTED, ...wrote("e1", trees[1]!), FAILED],
      { treesDir },
    );
    const { integritySha256: _old, ...body } = JSON.parse(readFileSync(caseFile, "utf8"));
    body.bundleFile = name;
    const integritySha256 = createHash("sha256").update(canonicalJson(body)).digest("hex");
    writeFileSync(caseFile, JSON.stringify({ ...body, integritySha256 }));
    return caseFile;
  };
  const refusal = (caseFile: string) =>
    Effect.runPromise(
      Effect.flip(verifyCaptureFile(caseFile)).pipe(Effect.provide(NodeServices.layer)),
    );

  it("reads no neighbour a case names, nor says its digest", async () => {
    const caseFile = await naming("sample.txt");
    const secret = "mine";
    writeFileSync(join(caseFile, "..", "sample.txt"), secret);
    const error = await refusal(caseFile);
    expect(error.kind).toBe("InvalidCase");
    expect(error.message).toContain("trees.bundle");
    expect(error.message).not.toContain(createHash("sha256").update(secret).digest("hex"));
  });

  it("does not say the digest of another trees.bundle either", async () => {
    const caseFile = await naming("trees.bundle");
    const bundle = join(caseFile, "..", "trees.bundle");
    writeFileSync(bundle, "mine");
    const error = await refusal(caseFile);
    expect(error.kind).toBe("BundleIntegrityMismatch");
    expect(error.message).not.toContain(createHash("sha256").update("mine").digest("hex"));
  });

  it("reads no case and no bundle past its size", async () => {
    const caseFile = await naming("trees.bundle");
    const bundle = join(caseFile, "..", "trees.bundle");
    truncateSync(bundle, 2 ** 30 + 1);
    expect((await refusal(caseFile)).message).toContain("is larger than 1024 MiB");
    truncateSync(caseFile, 64 * 2 ** 20 + 1);
    const error = await refusal(caseFile);
    expect(error.kind).toBe("InvalidCase");
    expect(error.message).toContain("is larger than 64 MiB");
  });
});
