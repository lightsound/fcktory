import { foldName } from "./names.ts";
import { isTable, readStrictJson } from "./strict-json.ts";

/*
 * Which package manager a repository's dependencies are installed with (docs/design/deps-store.md
 * §12-9): told by the lockfile at the top of its base commit, never by a tree an AI changed.
 * Bun alone has an inside so far; a repository of another is refused by name, never installed
 * by a manager that is not its own.
 */

type Manager =
  | { readonly kind: "none" }
  /** `version`: the one its packageManager field names, where it has one. */
  | { readonly kind: "bun"; readonly version?: string }
  | { readonly kind: "refused"; readonly why: string };

const LOCKFILES: ReadonlyMap<string, string> = new Map([
  ["bun.lock", "bun"],
  ["bun.lockb", "bun's binary lockfile"],
  ["pnpm-lock.yaml", "pnpm"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
  ["yarn.lock", "yarn"],
]);

export const isLockfileName = (name: string): boolean => LOCKFILES.has(foldName(name));

/** What a manifest may ask to have installed. */
export const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

const BUN_VERSION = /^bun@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+[0-9A-Za-z.-]+)?$/;

const refused = (why: string) => ({ kind: "refused", why }) as const;

const topOf = (manifest: string) => {
  const read = readStrictJson(manifest);
  if ("why" in read) return refused(`package.json: ${read.why}`);
  const top = read.value;
  return isTable(top) ? ({ kind: "top", top } as const) : refused("package.json: not an object");
};

/** Whether a package.json asks for anything: an empty list of workspaces is none, as to bun. */
const asksIn = (top: Readonly<Record<string, unknown>>): boolean => {
  const named = top["workspaces"];
  const workspaces = (isTable(named) ? named["packages"] : named) ?? [];
  return (
    DEPENDENCY_FIELDS.some((field) => Object.keys(top[field] ?? {}).length > 0) ||
    !(Array.isArray(workspaces) && workspaces.length === 0)
  );
};

/** Whether the package.json at the top, if any, asks for anything, or why that cannot be told. */
export const asksOf = (manifest: string | undefined) => {
  if (manifest === undefined) return { kind: "nothing" } as const;
  const read = topOf(manifest);
  if (read.kind === "refused") return read;
  return { kind: asksIn(read.top) ? "something" : "nothing" } as const;
};

/** `paths`: every path of the base tree; `manifest`: the package.json at its top, if any. */
export const managerOf = (paths: ReadonlyArray<string>, manifest: string | undefined): Manager => {
  const found = paths.filter((path) => !path.includes("/") && isLockfileName(path)).toSorted();
  const odd = found.find((name) => !LOCKFILES.has(name));
  if (odd !== undefined) {
    return refused(`${JSON.stringify(odd)} is not the name of a lockfile, letter for letter`);
  }
  if (found.length > 1) return refused(`more than one lockfile: ${found.join(", ")}`);
  const lockfile = found[0];
  if (lockfile !== undefined && lockfile !== "bun.lock") {
    return refused(`${LOCKFILES.get(lockfile)} (${lockfile}) is not supported yet`);
  }
  if (manifest === undefined) return { kind: lockfile === undefined ? "none" : "bun" };
  const read = topOf(manifest);
  if (read.kind === "refused") return read;
  const { top } = read;
  if (lockfile === undefined) {
    return asksIn(top) ? refused("there are dependencies but no lockfile") : { kind: "none" };
  }
  const named = top["packageManager"];
  if (named === undefined) return { kind: "bun" };
  const version = typeof named === "string" ? BUN_VERSION.exec(named)?.[1] : undefined;
  return version === undefined
    ? refused(
        `packageManager is ${JSON.stringify(named)}, which does not name an exact version of bun`,
      )
    : { kind: "bun", version };
};
