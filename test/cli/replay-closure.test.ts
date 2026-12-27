import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/*
 * docs/design/m4-council-replay.md §4, the fourth barrier: what `fcktory replay` is made of
 * holds nothing that ships. Every file its entry loads, however far down, is looked at.
 */

const ROOT = join(import.meta.dirname, "../..");
/** `import … from`, `export … from`, `import "…"` and `import("…")`, but for types alone. */
const IMPORTS =
  /(?:^|\n)\s*(?:import|export)\s+(?!type\b)[^;'"]*?from\s*["'](\.[^"']+)["']|import\s*\(?\s*["'](\.[^"']+)["']/g;

const loadedBy = (entry: string): ReadonlySet<string> => {
  const seen = new Set<string>();
  const queue = [join(ROOT, entry)];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, from, bare] of readFileSync(file, "utf8").matchAll(IMPORTS))
      queue.push(resolve(dirname(file), (from ?? bare)!));
  }
  return new Set([...seen].map((file) => relative(ROOT, file)));
};

describe("what fcktory replay is made of", () => {
  it("loads the live parts, and nothing of src/ship", () => {
    const loaded = [...loadedBy("src/cli/replay.ts")];
    expect(loaded).toContain("src/cli/live.ts");
    expect(loaded).toContain("src/engine/drive.ts");
    expect(loaded.filter((file) => file.startsWith("src/ship/"))).toEqual([]);
  });

  it("would see them: fcktory run loads the shipper", () => {
    expect(loadedBy("src/cli/run.ts")).toContain("src/ship/shipper.ts");
  });
});
