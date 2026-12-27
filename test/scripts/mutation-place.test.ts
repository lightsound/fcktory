import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mutationRefusal } from "../../scripts/mutation-place.ts";

const ROOT = join(import.meta.dirname, "../..");

const onMac = process.platform === "darwin";

const node = (args: ReadonlyArray<string>) =>
  spawnSync(process.execPath, [...args], { cwd: ROOT, encoding: "utf8" });

describe("where mutants may run (#32)", () => {
  it("is never a Mac", () => {
    expect(mutationRefusal("darwin")).toMatch(/throwaway machine/);
    expect(mutationRefusal("linux")).toBeUndefined();
  });

  // Only on a real Mac: elsewhere these would begin.
  it.skipIf(!onMac).each([["diff"], ["nightly"], ["cold"], ["cold --in-worktree"], [""]])(
    "verify %s stops on a Mac before any gate",
    (args) => {
      const run = node(["scripts/verify.ts", ...args.split(" ").filter((arg) => arg !== "")]);
      expect(run.status).toBe(1);
      expect(run.stderr).toMatch(/throwaway machine/);
      expect(run.stdout).toBe("");
    },
  );

  // It runs no test, and the only source given does not exist: let through, it has nothing to do.
  const mutator = [
    "node_modules/@mizchi/mutator/dist/cli.js",
    "skipped",
    "--include",
    "src/no-such-file.ts",
  ];
  it.skipIf(!onMac)("mutator itself stops there too", () => {
    const run = node(mutator);
    expect(run.status).not.toBe(0);
    expect(run.stdout + run.stderr).toMatch(/throwaway machine/);
  });
  it.skipIf(onMac)("mutator goes on elsewhere", () => {
    const run = node(mutator);
    expect(run.stdout + run.stderr).not.toMatch(/throwaway machine/);
    expect(run.status).toBe(0);
  });
});
