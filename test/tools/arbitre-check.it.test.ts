import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { ToolRunner } from "../../src/engine/services.ts";
import { macSeatbeltDriver } from "../../src/sandbox/mac/driver.ts";
import { snapshotToolRunnerLayer } from "../../src/tools/snapshot-runner.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";

/** The arbitre check (docs/technical-decisions.md, "arbitre") in a real Mac Tool Box; it downloads arbitre. */
if (process.env.FCK_SANDBOX_IT === "mac") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-arbitre-")));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const tools = join(root, "tools");
  const good = "on:\n  push:\n    branches: [main]\njobs:\n  a:\n    runs-on: ubuntu-latest\n";
  const steps = (run: string) => `    steps:\n      - run: ${run}\n`;
  const clean = good + steps("echo hi");
  const typo = clean.replace("branches: [main]", "branch: main");

  const tool = {
    kind: "tool" as const,
    id: "t",
    checkId: "workflows",
    command: ["arbitre-check"],
    checkSpecDigest: "d",
    label: "t",
    station: "lab_fast" as const,
    exitCodePortMap: { "0": "pass", "1": "fail" },
    covers: ["workflows"],
    timeoutMs: 30_000,
    portJsonSchemas: {},
  };

  describe("arbitre-check in a real Tool Box", { timeout: 120_000 }, () => {
    it("judges the workflows by its own rules, and no tree without them", async () => {
      execFileSync(join(import.meta.dirname, "../../scripts/checks/install-arbitre.sh"), [tools]);
      mkdirSync(join(root, "checks"));
      const trees = treeStoreLayer({
        gitDir: join(root, "trees.git"),
        scratch: join(root, "scratch"),
      });
      const runner = snapshotToolRunnerLayer({
        toolchain: {
          commands: {
            "arbitre-check": join(tools, "arbitre-check"),
            arbitre: join(tools, "arbitre"),
          },
          path: ["/usr/bin", "/bin"],
          mounts: [tools],
        },
        lockfile: null,
        scratch: join(root, "checks"),
        reports: join(root, "reports"),
      }).pipe(Layer.provideMerge(Layer.merge(trees, macSeatbeltDriver())));
      const check = (name: string, files: Readonly<Record<string, string>>) =>
        Effect.gen(function* () {
          const dir = join(root, name);
          mkdirSync(join(dir, ".github/workflows"), { recursive: true });
          writeFileSync(join(dir, "README.md"), "a\n");
          for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
          const treeSha = yield* (yield* TreeStore).snapshot(dir, EMPTY_TREE);
          return yield* (yield* ToolRunner).check({
            scope: [],
            nodeId: "t",
            node: tool as never,
            treeSha,
            baseTreeSha: EMPTY_TREE,
          } as never);
        });
      const ci = ".github/workflows/ci.yml";
      const out = await Effect.runPromise(
        Effect.all({
          clean: check("clean", { [ci]: clean }),
          typo: check("typo", { [ci]: typo }),
          injected: check("injected", {
            [ci]: good + steps('echo "${{ github.event.head_commit.message }}"'),
          }),
          ownConfig: check("own-config", {
            [ci]: typo,
            ".github/arbitre.yaml": "rules:\n  workflow-syntax: off\n",
          }),
          ownIgnore: check("own-ignore", {
            [ci]: typo.replace("    branch:", "    # arbitre ignore=workflow-syntax\n    branch:"),
          }),
          none: check("none", {}),
        }).pipe(Effect.provide(runner)),
      );
      expect(out.clean).toMatchObject({ _tag: "exited", port: "pass" });
      for (const bad of [out.typo, out.injected, out.ownConfig, out.ownIgnore])
        expect(bad).toMatchObject({ _tag: "exited", port: "fail" });
      expect(out.none).toMatchObject({ _tag: "failed", failure: "check_unmapped_exit" });
    });
  });
} else {
  describe.skip("arbitre-check in a real Tool Box (set FCK_SANDBOX_IT=mac)", () => {
    it("runs on a Mac only", () => {});
  });
}
