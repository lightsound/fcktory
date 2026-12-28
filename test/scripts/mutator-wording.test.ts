import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, loadPlugins } from "@mizchi/mutator";
import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vitest";
import place from "../../scripts/mutator-place.ts";
import wording from "../../scripts/mutator-wording.ts";

const ROOT = join(import.meta.dirname, "../..");

/** The texts of `source` that no mutant is made in. */
const ignored = (source: string): ReadonlyArray<string> => {
  const found: Array<string> = [];
  const visit = (node: never, parent: never, key: string): void => {
    const { type, start, end } = node as { type?: string; start: number; end: number };
    if (typeof type !== "string") return;
    const text = (range: { start: number; end: number }) => source.slice(range.start, range.end);
    if (wording.shouldIgnore(node, { source, parent, key, text })) {
      found.push(source.slice(start, end));
      return;
    }
    for (const [name, child] of Object.entries(node))
      for (const one of Array.isArray(child) ? child : [child])
        if (typeof one === "object" && one !== null) visit(one as never, node, name);
  };
  const { program, errors } = parseSync("a.ts", source);
  expect(errors).toEqual([]);
  visit(program as never, undefined as never, "");
  return found;
};

describe("the wording no mutant is made in (#32)", () => {
  it("is a description of the CLI's, and what a filter says it expected", () => {
    expect(ignored('Flag.String("run").pipe(Flag.withDescription("The run"))')).toEqual([
      '"The run"',
    ]);
    expect(ignored("Command.withDescription(`Runs it`)")).toEqual(["`Runs it`"]);
    expect(ignored('Schema.makeFilter(ok, { expected: "a run id" })')).toEqual([
      '{ expected: "a run id" }',
    ]);
  });

  it("is no name, path, value or condition, nor wording put together at run time", () => {
    for (const source of [
      'Flag.String("run")',
      'Flag.withDefault("main")',
      "Flag.withDescription(text)",
      "Flag.withDescription(`Runs ${name}`)",
      'Flag.withDescription(isMac ? "a" : "b")',
      'withDescription("a function of our own")',
      'Schema.makeFilter((s) => s !== "x")',
      'Schema.makeFilter(ok, { expected: "a run id", abort: true })',
      "Schema.makeFilter(ok, { expected: name })",
      'Schema.makeFilter({ expected: "x" })',
      'attest({ expected: "abc" })',
      'const found = { expected: "abc" }',
    ])
      expect(ignored(source), source).toEqual([]);
  });

  it("is little of the source, and all of it in the CLI's flags and the schemas' filters", () => {
    const found = globSync("src/**/*.ts", { cwd: ROOT }).flatMap((file) =>
      ignored(readFileSync(join(ROOT, file), "utf8")).map(() => file),
    );
    expect(found.length).toBeGreaterThan(20);
    expect(
      [...new Set(found)].filter((file) => !/^src\/(cli|run|spec|stream)\//.test(file)),
    ).toEqual([]);
  });

  it("is what mutator is set to leave out", async () => {
    const loaded = await loadConfig(ROOT);
    const { ignorers, mutators } = await loadPlugins(ROOT, loaded?.config.plugins ?? []);
    expect(ignorers.map(({ name }) => name)).toEqual([place.name, wording.name]);
    expect(mutators).toEqual([]);
  });
});
