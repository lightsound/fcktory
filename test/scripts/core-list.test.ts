import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CoreLists, LISTS, misplaced, stale, watchedDirs } from "../../scripts/core-list.ts";

/* mutation-core.json places every source beside the safety core (AGENTS.md「安全の中核」). */

const ROOT = join(import.meta.dirname, "../..");
const lists = (over: Partial<CoreLists> = {}): CoreLists => ({
  core: ["src/engine/decide.ts", "src/store/**"],
  coreNext: [],
  auditOnly: [],
  outside: [],
  ...over,
});

describe("the folders that are watched", () => {
  it("are those a file of the core is named in by itself, each once", () => {
    const core = ["src/engine/decide.ts", "src/engine/plan.ts", "src/store/**", "src/ir/cast.ts"];
    expect(watchedDirs(core)).toEqual(["src/engine", "src/ir"]);
  });
});

describe("a source beside the core", () => {
  it("is misplaced when no list names it: one cut out of a core file, in a folder of its own too", () => {
    const sources = [
      "src/engine/decide.ts",
      "src/engine/decide-par.ts",
      "src/engine/decide/par.ts",
    ];
    expect(misplaced(lists(), sources)).toEqual([
      { path: "src/engine/decide-par.ts", lists: [] },
      { path: "src/engine/decide/par.ts", lists: [] },
    ]);
  });

  it.each(LISTS.filter((list) => list !== "core"))("is placed by %s", (list) => {
    const placed = lists({ [list]: ["src/engine/drive.ts", "src/engine/decide/**"] });
    const sources = ["src/engine/decide.ts", "src/engine/drive.ts", "src/engine/decide/par.ts"];
    expect(misplaced(placed, sources)).toEqual([]);
  });

  it("is misplaced when two lists name it", () => {
    const twice = lists({ outside: ["src/engine/decide.ts"], auditOnly: ["src/engine/*.ts"] });
    expect(misplaced(twice, ["src/engine/decide.ts", "src/engine/drive.ts"])).toEqual([
      { path: "src/engine/decide.ts", lists: ["core", "auditOnly", "outside"] },
    ]);
  });

  it("is left alone in a folder that is the core as a whole, or that has none of it", () => {
    expect(misplaced(lists(), ["src/store/new.ts", "src/cli/do.ts"])).toEqual([]);
  });
});

describe("an entry that names no source", () => {
  it("is stale outside the core, where a path may be listed before it is written", () => {
    const some = lists({
      core: ["src/engine/decide.ts", "src/engine/soon.ts"],
      coreNext: ["src/engine/moves.ts"],
      auditOnly: ["src/sandbox/mac/gone.ts"],
      outside: ["src/engine/drive.ts", "src/ir/doctor/**", "src/ir/gone/**"],
    });
    const sources = ["src/engine/decide.ts", "src/engine/drive.ts", "src/ir/doctor/shape.ts"];
    expect(stale(some, sources)).toEqual([
      "src/engine/moves.ts",
      "src/sandbox/mac/gone.ts",
      "src/ir/gone/**",
    ]);
  });
});

describe("mutation-core.json", () => {
  const read = JSON.parse(readFileSync(join(ROOT, "mutation-core.json"), "utf8")) as CoreLists;
  const sources = globSync("src/**/*.ts", { cwd: ROOT }).sort();

  it("places every source beside the core in exactly one list", () => {
    expect(
      misplaced(read, sources),
      "write each of these in one list of mutation-core.json: core (audit and mutation), auditOnly (audit; not fit for mutation) or outside",
    ).toEqual([]);
  });

  it("names nothing outside the core that is not there", () => {
    expect(stale(read, sources)).toEqual([]);
  });
});
