import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Recipe } from "../../src/do/kit.ts";
import { recipeDigest } from "../../src/do/recipe.ts";

/** Registers a workflow as `fcktory do flow add` leaves it. */
export const registerWorkflow = (home: string, recipe: Recipe): void => {
  const source = "// test\n";
  mkdirSync(join(home, "workflows"), { recursive: true });
  writeFileSync(
    join(home, "workflows", `${recipe.name}.json`),
    JSON.stringify({
      version: 1,
      name: recipe.name,
      recipe,
      source,
      sourceDigest: createHash("sha256").update(source).digest("hex"),
      digest: recipeDigest(recipe),
      registeredAt: "2026-12-26T00:00:00.000Z",
    }),
  );
};
