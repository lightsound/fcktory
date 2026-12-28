/*
 * Which models a run of scripts/check-models.ts checks. A model is checked again when its answer
 * may have changed: its own file, or a file it reads, is not what it was. A model written by hand
 * reads no code of ours, so a change to src/ never reaches it; one that walks the real `decide`
 * is reached by every file that `decide` is made of.
 */
import { posix } from "node:path";

/** A relative import or re-export: `from "./x.ts"`, `import "./x.ts"` and `import("./x.ts")`. */
const RELATIVE = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g;

/**
 * The files that `file` is made of, by path from the root and in order: itself and what it
 * imports, to the end. `read` gives a file's text, or undefined for one that is not there (it
 * is named all the same: a file that comes back is a change).
 */
export const reads = (
  file: string,
  read: (path: string) => string | undefined,
): ReadonlyArray<string> => {
  const seen = new Set<string>([file]);
  const queue = [file];
  for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
    for (const [, to] of (read(at) ?? "").matchAll(RELATIVE)) {
      const path = posix.normalize(posix.join(posix.dirname(at), to ?? ""));
      if (!seen.has(path)) {
        seen.add(path);
        queue.push(path);
      }
    }
  }
  return [...seen].toSorted();
};

/** A change to one of these may change what the checker says of any model. */
const CHECKER = new Set([
  "scripts/check-models.ts",
  "scripts/models-plan.ts",
  "pnpm-lock.yaml",
  ".node-version",
]);

/** The models, of those whose reads are given, that a change to these files can reach. */
export const modelsFor = (
  changed: ReadonlyArray<string>,
  closures: Readonly<Record<string, ReadonlyArray<string>>>,
): ReadonlyArray<string> => {
  const all = Object.keys(closures);
  if (changed.some((path) => CHECKER.has(path))) return all;
  const touched = new Set(changed);
  return all.filter((model) => closures[model]?.some((path) => touched.has(path)));
};

/** The models that these parts of names ask for (all, when none is given), or the parts that name none. */
export const named = (
  parts: ReadonlyArray<string>,
  models: ReadonlyArray<string>,
): { readonly models: ReadonlyArray<string> } | { readonly unknown: ReadonlyArray<string> } => {
  const unknown = parts.filter((part) => !models.some((model) => model.includes(part)));
  if (unknown.length > 0) return { unknown };
  return {
    models: models.filter((model) => parts.length === 0 || parts.some((p) => model.includes(p))),
  };
};
