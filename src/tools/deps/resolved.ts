import { catalogUsers, checkBunLock, lockedCatalogs, targetOf, whatEachGets } from "./bun-lock.ts";
import { type Catalogs, writtenOut } from "./catalog.ts";
import { type DependencyChange, isRange } from "./changes.ts";
import { isPackageName } from "./names.ts";

/*
 * What came of having bun write a lockfile for a package.json an AI changed (docs/design/
 * deps-store.md §11-3, §12-8): why bun could not, in words of the factory's own for the AI to
 * read; and what is other than before, for the owner. Pure.
 */

/** A workspace that gets another version, or package, by a name it asked for before too. */
export interface Place {
  readonly path: string;
  /** As "name@version". */
  readonly from: string;
  readonly to: string;
}

/** What a change made of a package that is installed, whoever asked for it. */
export interface PackageChange {
  readonly name: string;
  /**
   * `kept`: asked for otherwise than before, in the versions it had. `moved`: those too, but not
   * each to who had it.
   */
  readonly kind: "added" | "changed" | "removed" | "kept" | "moved";
  /** Its versions before and after, several where it is there several times. */
  readonly from?: ReadonlyArray<string>;
  readonly to?: ReadonlyArray<string>;
  /** Where it changed, where the versions alone do not tell; none of a package that asks. */
  readonly places?: ReadonlyArray<Place>;
}

/** What a package.json asks for otherwise than before. */
interface Asked extends DependencyChange {
  /** The registry's package, where `name` was another name for it. */
  readonly package?: string;
  /** Of a line of a catalog: each package.json that takes it, and "overrides" where they do. */
  readonly usedBy?: ReadonlyArray<string>;
}

/** What is other than before: what is installed, and, apart from it, what is asked for. */
interface Changes<Package = PackageChange> {
  readonly packages: ReadonlyArray<Package>;
  readonly asked: ReadonlyArray<Asked>;
}

/** `published`: when each of its versions was, by the registry's word; none it did not give. */
export type DatedChange = PackageChange & {
  readonly published: Readonly<Record<string, string>>;
};
export type DatedChanges = Changes<DatedChange>;

const NOT_THERE = /^error: GET https:\/\/registry\.npmjs\.org\/(\S+) - 404$/;
const NO_VERSION = /^error: No version matching "([^"]*)" found for specifier "([^"]*)" \((.*)\)$/;
const TOO_YOUNG = /^blocked by minimum-release-age: (\d+) seconds$/;
/** Said after one of the above, or of something else. */
const FOLLOWS = /^error: \S+ failed to resolve$/;

const hoursOf = (seconds: number) => Math.round((seconds / 3600) * 10) / 10;

const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return "";
  }
};

const reasonOf = (line: string): string | undefined => {
  const missing = NOT_THERE.exec(line)?.[1];
  if (missing !== undefined) {
    const name = decoded(missing);
    return isPackageName(name) ? `${name} is not in the public npm registry` : undefined;
  }
  const [, range, name, why] = NO_VERSION.exec(line) ?? [];
  if (name === undefined || !isPackageName(name)) return undefined;
  const wanted = isRange(range) ? `${name}@${range}` : name;
  const age = TOO_YOUNG.exec(why!)?.[1];
  return age === undefined
    ? `no published version matches ${wanted}`
    : `every version that matches ${wanted} was published less than ${hoursOf(Number(age))} hours ago, which is too new to install: ask for an older one`;
};

/**
 * Why bun could not write the lockfile, by what it printed, or undefined where any of it is not
 * the package.json's doing (the network, the registry, bun itself).
 */
export const whyUnresolved = (said: string): ReadonlyArray<string> | undefined => {
  const lines = said
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("error:") && !FOLLOWS.test(line));
  const reasons = lines.map(reasonOf);
  return reasons.length === 0 || reasons.includes(undefined)
    ? undefined
    : [...new Set(reasons as ReadonlyArray<string>)];
};

const versionsIn = (lockfile: string | null): ReadonlyMap<string, ReadonlyArray<string>> => {
  if (lockfile === null) return new Map();
  const lock = checkBunLock(lockfile);
  if ("why" in lock) throw new Error(lock.why);
  const found = new Map<string, Set<string>>();
  for (const { name, version } of lock.packages) {
    found.set(name, (found.get(name) ?? new Set()).add(version));
  }
  return new Map([...found].map(([name, versions]) => [name, [...versions].toSorted()]));
};

/** The package `spec` asks for under another's `name`, written out or by a catalog. */
const realName = (catalogs: Catalogs, name: string, spec: string | undefined) =>
  spec === undefined ? undefined : targetOf(writtenOut(catalogs, name, spec) ?? spec);

/** Who gets something else in `to` by a name asked for in both, and the packages it is of. */
const movesOf = (from: string, to: string | null) => {
  if (to === null) return [];
  const before = whatEachGets(from);
  return [...whatEachGets(to)].flatMap(([id, { path, idents }]) => {
    const [had, has] = [[...(before.get(id)?.idents ?? [])].toSorted(), [...idents].toSorted()];
    if (had.length === 0 || had.join() === has.join()) return [];
    const names = new Set([...had, ...has].map((ident) => ident.slice(0, ident.indexOf("@", 1))));
    const place = path === undefined ? [] : [{ path, from: had.join(), to: has.join() }];
    return [{ names, place }];
  });
};

/**
 * What is other in lockfile `to` (null: none is left) than in `from`, both checked, by the
 * changes to what is asked for: those packages first, and in the order of names.
 */
export const packageChanges = (
  from: string,
  to: string | null,
  changes: ReadonlyArray<DependencyChange>,
): Changes => {
  const before = versionsIn(from);
  const after = versionsIn(to);
  const had = lockedCatalogs(from);
  const has: Catalogs = to === null ? new Map() : lockedCatalogs(to);
  const asked = changes.map((change): Asked => {
    const { field, name } = change;
    const target = realName(had, name, change.from) ?? realName(has, name, change.to);
    const isLine = field === "catalog" || field.startsWith("catalogs.");
    const users = change.to === undefined || to === null ? from : to;
    return {
      ...change,
      ...(target === undefined ? {} : { package: target }),
      ...(isLine ? { usedBy: catalogUsers(users, field, name) } : {}),
    };
  });
  // Only a base has other names for a package: no change may add one, but by the base's catalog.
  const isAsked = new Set(
    changes.flatMap(({ name, from: old, to: next }) => [
      ...(old === undefined ? [] : [realName(had, name, old) ?? name]),
      ...(next === undefined ? [] : [realName(has, name, next) ?? name]),
    ]),
  );
  const moves = movesOf(from, to);
  const packages = [...new Set([...before.keys(), ...after.keys()])]
    .toSorted()
    .flatMap((name): ReadonlyArray<PackageChange> => {
      const had = before.get(name);
      const has = after.get(name);
      if (had === undefined) return [{ name, kind: "added", to: has! }];
      if (has === undefined) return [{ name, kind: "removed", from: had }];
      const its = moves.filter(({ names }) => names.has(name));
      const places = its.flatMap(({ place }) => place);
      if (had.join() === has.join()) {
        if (its.length > 0) return [{ name, kind: "moved", from: had, to: has, places }];
        return isAsked.has(name) ? [{ name, kind: "kept", from: had, to: has }] : [];
      }
      const isTold = places.length === 0 || (had.length === 1 && has.length === 1);
      return [{ name, kind: "changed", from: had, to: has, ...(isTold ? {} : { places }) }];
    });
  return {
    packages: packages.toSorted(
      (a, b) => Number(isAsked.has(b.name)) - Number(isAsked.has(a.name)),
    ),
    asked,
  };
};
