import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { modelsFor, named, reads } from "../../scripts/models-plan.ts";

const ROOT = join(import.meta.dirname, "../..");

const MODELS = [
  "run-writers.tla.ts",
  "m3-gate-ship.tla.ts",
  "m4-parallel.tla.ts",
  "m4-quota.tla.ts",
];

/** A tree of files as text, by path from the root. */
const tree = (files: Record<string, string>) => (path: string) => files[path];

describe("reads: the files a model's check depends on", () => {
  it("is the model alone when it imports nothing of ours", () => {
    const read = tree({ "models/a.tla.ts": 'import { spec } from "tla";\n' });
    expect(reads("models/a.tla.ts", read)).toEqual(["models/a.tla.ts"]);
  });

  it("follows relative imports to the end, each file once", () => {
    const read = tree({
      "models/a.tla.ts": 'import { decide } from "../src/engine/decide.ts";\n',
      "src/engine/decide.ts":
        'import type { Plan } from "./plan.ts";\nexport { fold } from "../reducer/fold.ts";\n',
      "src/engine/plan.ts": 'import { decide } from "./decide.ts";\n',
      "src/reducer/fold.ts": 'import { Effect } from "effect";\n',
    });
    expect(reads("models/a.tla.ts", read)).toEqual([
      "models/a.tla.ts",
      "src/engine/decide.ts",
      "src/engine/plan.ts",
      "src/reducer/fold.ts",
    ]);
  });

  it("names a file that is imported and is not there, so that its coming back counts", () => {
    const read = tree({ "models/a.tla.ts": 'import { x } from "../src/gone.ts";\n' });
    expect(reads("models/a.tla.ts", read)).toEqual(["models/a.tla.ts", "src/gone.ts"]);
  });
});

describe("modelsFor: the models a change can reach", () => {
  const closures = {
    "hand.tla.ts": ["models/hand.tla.ts"],
    "real.tla.ts": ["models/real.tla.ts", "src/engine/decide.ts", "src/ir/types.ts"],
  };

  it("is none when nothing a model reads has changed", () => {
    expect(
      modelsFor(["src/cli/main.ts", "docs/a.md", "test/engine/decide.test.ts"], closures),
    ).toEqual([]);
  });

  it("is the model whose own file changed", () => {
    expect(modelsFor(["models/hand.tla.ts"], closures)).toEqual(["hand.tla.ts"]);
  });

  it("is the model that reads the code that changed, and not the one written by hand", () => {
    expect(modelsFor(["src/ir/types.ts"], closures)).toEqual(["real.tla.ts"]);
  });

  it.each([
    ["scripts/check-models.ts"],
    ["scripts/models-plan.ts"],
    ["pnpm-lock.yaml"],
    [".node-version"],
  ])("is every model when %s changed: the checker itself may say something else", (path) => {
    expect(modelsFor([path], closures)).toEqual(["hand.tla.ts", "real.tla.ts"]);
  });
});

describe("named: the models asked for by a part of their names", () => {
  it("is every model when none is asked for", () => {
    expect(named([], MODELS)).toEqual({ models: MODELS });
  });

  it("is each model a part names, in the order of the list", () => {
    expect(named(["m4-"], MODELS)).toEqual({ models: ["m4-parallel.tla.ts", "m4-quota.tla.ts"] });
    expect(named(["quota", "writers"], MODELS)).toEqual({
      models: ["run-writers.tla.ts", "m4-quota.tla.ts"],
    });
  });

  it("refuses a part that names no model: nothing checked is not a pass", () => {
    expect(named(["m4-", "nosuch"], MODELS)).toEqual({ unknown: ["nosuch"] });
  });
});

describe("check-models, run for real", () => {
  const run = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
    spawnSync(process.execPath, ["scripts/check-models.ts", ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, ...env },
    });

  it("fails when asked for a model that is not there", () => {
    const result = run(["nosuch"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/no model is named 'nosuch'/);
    expect(result.stdout).toBe("");
  });

  it("the real models' reads are found: the hand-written two read themselves alone", () => {
    const read = (path: string) => {
      const out = spawnSync("git", ["show", `HEAD:${path}`], { cwd: ROOT, encoding: "utf8" });
      return out.status === 0 ? out.stdout : undefined;
    };
    expect(reads("models/run-writers.tla.ts", read)).toEqual(["models/run-writers.tla.ts"]);
    expect(reads("models/m3-gate-ship.tla.ts", read)).toEqual(["models/m3-gate-ship.tla.ts"]);
    const parallel = reads("models/m4-parallel.tla.ts", read);
    expect(parallel).toContain("src/engine/decide.ts");
    expect(parallel).toContain("src/engine/trail.ts");
    expect(parallel.length).toBeGreaterThan(10);
  });

  // A check cut short: the smallest model, with far less time than Node takes to start. Another
  // work tree's checker of the same model may run on the machine (the four shares of a rented
  // cold): one is started here, and is none of ours.
  it("says undecided of a check that ran out of time, fails, and leaves no checker behind", () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "fck-models-"));
    mkdirSync(join(elsewhere, "dist"));
    writeFileSync(join(elsewhere, "dist", "cli.js"), "setTimeout(() => {}, 120_000);\n");
    const other = spawn(
      process.execPath,
      [join(elsewhere, "dist", "cli.js"), join(elsewhere, "m3-gate-ship.tla.ts"), "-noTE"],
      { stdio: "ignore" },
    );
    try {
      const result = run(["m3-gate-ship"], { CHECK_MODELS_SECONDS: "0.2" });
      expect(result.status).toBe(1);
      expect(result.stdout).toMatch(/all rules: undecided \(no answer in 0\.2s\)/);
      expect(result.stdout).not.toMatch(/all rules: exit/);
      const left = spawnSync("ps", ["-A", "-o", "args"], { encoding: "utf8" }).stdout;
      // The checker's own command line, from its first word: not a shell that only names it.
      const checker = /^\S+ (?:--\S+ )*\S*[/\\]dist[/\\]cli\.js (\S*m3-gate-ship\S*) -noTE$/;
      const models = left.split("\n").flatMap((line) => checker.exec(line.trim())?.[1] ?? []);
      expect(models).toContain(join(elsewhere, "m3-gate-ship.tla.ts"));
      expect(models.filter((model) => model.startsWith(`${ROOT}${sep}`))).toEqual([]);
    } finally {
      other.kill("SIGKILL");
      rmSync(elsewhere, { recursive: true, force: true });
    }
  }, 120_000);

  it("names what it would check, and checks none of it", () => {
    expect(run(["--list", "m4-"]).stdout).toBe("m4-parallel.tla.ts\nm4-quota.tla.ts\n");
    expect(run(["--list"]).stdout.trim().split("\n")).toEqual([
      "run-writers.tla.ts",
      "m3-gate-ship.tla.ts",
      "m4-parallel.tla.ts",
      "m4-quota.tla.ts",
    ]);
  });

  // The work tree may hold changes of its own, so only the two ends are certain.
  it("since a base: no model when nothing changed, and never one that is not ours", () => {
    const changed = spawnSync("git", ["diff", "--name-only", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    const result = run(["--list", "--changed", "HEAD"]);
    expect(result.status).toBe(0);
    if (changed.stdout.trim() === "") {
      expect(result.stdout).toMatch(
        /^no model, and nothing a model reads, has changed since HEAD: none checked\n$/,
      );
    } else {
      for (const line of result.stdout.trim().split("\n")) {
        expect(line).toMatch(/\.tla\.ts$|^no model, and nothing a model reads/);
      }
    }
  });

  it("refuses --changed with no base, and a base that git does not know", () => {
    expect(run(["--changed"]).status).toBe(1);
    const unknown = run(["--changed", "no-such-ref"]);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toMatch(/git diff --name-only no-such-ref/);
  });
});
