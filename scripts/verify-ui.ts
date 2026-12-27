/*
 * What gate 1 wants of the viewer's own dependencies. The viewer is installed by itself, from its
 * own npm lockfile. Pure.
 */

export const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/;

/** The one form npm writes: 64 bytes in base64, so four bits of the last letter are none. */
const SHA512 = /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/;

const REGISTRY = "https://registry.npmjs.org/";

export interface UiPackage {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
}

export interface UiLock {
  /** By where each is installed: `node_modules/a/node_modules/b`; the viewer itself is `""`. */
  readonly packages: Readonly<
    Record<
      string,
      {
        /** Only where it is not the one the path says: an alias. */
        readonly name?: string;
        readonly version?: string;
        readonly resolved?: string;
        readonly integrity?: string;
      }
    >
  >;
}

export const uiProblems = ({
  pkg,
  lock,
  root,
  isForbidden,
}: {
  readonly pkg: UiPackage;
  readonly lock: UiLock;
  /** The root's versions of the tools both use; its `vite` is the workspace's override. */
  readonly root: Readonly<Record<"vite" | "vitest" | "vite-plus", string | undefined>>;
  readonly isForbidden: (name: string) => boolean;
}): ReadonlyArray<string> => {
  const pins = { ...pkg.dependencies, ...pkg.devDependencies };
  const problems: Array<string> = [];
  for (const [name, version] of Object.entries(pins)) {
    // An alias (npm:<name>@<version>) is pinned by the version it ends with.
    if (!EXACT_VERSION.test(version.replace(/^npm:@?[^@]+@/, ""))) {
      problems.push(`packages/ui: ${name}@${version} is not an exact pin`);
    }
  }
  const locked = Object.entries(lock.packages).flatMap(([path, { name }]) =>
    path === ""
      ? []
      : [path.replace(/^.*node_modules\//, ""), ...(name === undefined ? [] : [name])],
  );
  if (locked.length === 0) problems.push("packages/ui: no locked package was inspected");
  for (const name of new Set([...Object.keys(pins), ...locked])) {
    if (isForbidden(name)) {
      problems.push(`packages/ui: forbidden package ${name} (docs/technical-decisions.md)`);
    }
  }
  for (const [path, { resolved, integrity }] of Object.entries(lock.packages)) {
    if (path === "") continue;
    if (resolved?.startsWith(REGISTRY) !== true) {
      problems.push(`packages/ui: ${path} is not locked to registry.npmjs.org (${resolved})`);
    }
    if (integrity === undefined || !SHA512.test(integrity)) {
      problems.push(`packages/ui: ${path} is locked without a sha512 integrity (${integrity})`);
    }
  }
  for (const [name, pin] of Object.entries(pins)) {
    const at = lock.packages[`node_modules/${name}`];
    const found = at?.name === undefined ? at?.version : `npm:${at.name}@${at.version}`;
    if (found !== pin) {
      problems.push(`packages/ui: ${name} is locked at ${found}, not at the pinned ${pin}`);
    }
  }
  for (const [name, version] of Object.entries(root)) {
    if (pins[name] !== version) {
      problems.push(`packages/ui: ${name} must be the root's (${version})`);
    }
  }
  return problems;
};
