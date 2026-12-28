import { Effect, Result } from "effect";
import { describe, expect, it } from "vitest";
import { runnerOptions } from "../../src/run/runner-options.ts";
import { RunRefused } from "../../src/engine/start.ts";
import { whyStopped } from "../../src/cli/machine.ts";
import { machineOf } from "../../src/spec/spec-parts.ts";

/* What a spec says its checks' packages are installed with (docs/design/deps-store.md §15). */

const read = (spec: Parameters<typeof machineOf>[0]) =>
  Effect.runSync(Effect.result(machineOf(spec, "/w/specs/run.json")));
const refusal = (spec: Parameters<typeof machineOf>[0]) => {
  const result = read(spec);
  return Result.isFailure(result) ? String(result.failure.userMessage) : "accepted";
};
const dirs = { checks: "/s/checks", reports: "/s/reports", deps: "/s/deps" };

describe("the dependencies of a spec", () => {
  it("are installed by the bun it names, relative to its own file, or by none", () => {
    const given = Result.getOrThrow(
      read({ dependencies: { bun: "../bun/bun", version: "1.4.4" } }),
    );
    expect(given.dependencies).toEqual({ bun: "/w/bun/bun", version: "1.4.4" });
    expect(Result.getOrThrow(read({}))).not.toHaveProperty("dependencies");
  });

  it("go by each tree's own lockfile, never by one of the machine's as well", () => {
    const dependencies = { bun: "/b/bun", version: "1.4.4" };
    expect(refusal({ dependencies, lockfile: "bun.lock" })).toMatch(
      /both dependencies and lockfile/,
    );
    expect(refusal({ dependencies, lockfile: null })).toBe("accepted");
  });

  it("are refused by a bun where no box may see it", () => {
    for (const bun of ["/usr/bin/bun", "/bun", "/opt/fck/bun"]) {
      expect(refusal({ dependencies: { bun, version: "1.4.4" } }), bun).toMatch(/refuses to mount/);
    }
  });

  it("bring what runs after them, by names the toolchain has", () => {
    const given = (afterInstall: ReadonlyArray<readonly [string, ...Array<string>]>) => ({
      dependencies: { bun: "/b/bun", version: "1.4.4", afterInstall },
    });
    const after = given([
      ["bun", "a.ts"],
      ["node", "b.mjs"],
    ]);
    expect(Result.getOrThrow(read(after)).dependencies).toEqual(after.dependencies);
    expect(refusal(given([["make"]]))).toMatch(/afterInstall runs 'make'/);
  });

  it("give the runner that bun, its folder once, and the run's own store", () => {
    const machine = { platform: "linux", node: "/n/bin/node", lockfile: null, dirs } as const;
    const dependencies = { bun: "/t/bun/bun", version: "1.4.4" };
    const mountsOf = (mounts: ReadonlyArray<string>) => {
      const toolchain = { commands: { node: "/n/bin/node" }, path: ["/n/bin"], mounts };
      return runnerOptions({ ...machine, toolchain, dependencies }).toolchain.mounts;
    };
    expect(mountsOf(["/t/bun/own"])).toEqual(["/t/bun", "/t/bun/own"]);
    expect(mountsOf(["/t"])).toEqual(["/t"]);
    expect(runnerOptions({ ...machine, toolchain: undefined, dependencies }).dependencies).toEqual({
      ...dependencies,
      store: "/s/deps",
    });
    const without = runnerOptions({ ...machine, toolchain: undefined });
    expect(without).not.toHaveProperty("dependencies");
    expect(without.toolchain).not.toHaveProperty("mounts");
  });
});

describe("a run taken back without the spec it was started from", () => {
  const mismatch = new RunRefused({ code: "toolchain_mismatch", reason: "recorded other" });

  it("is told to be given it, where what it runs with is other than on its record", () => {
    expect(whyStopped(mismatch, { resume: true, hasSpec: false })).toMatch(
      /^recorded other; .*same --spec with --resume/,
    );
    expect(whyStopped(mismatch, { resume: true, hasSpec: true })).toBe("recorded other");
    expect(whyStopped(mismatch, { resume: false, hasSpec: false })).toBe("recorded other");
    expect(whyStopped(new Error("else"), { resume: true, hasSpec: false })).toBe("else");
  });
});
