import { isTable, type Table } from "./strict-json.ts";

/*
 * Catalogs: versions a repository names once, for its workspaces to ask for as "catalog:" or
 * "catalog:<name>" (docs/design/deps-store.md §16). Read as bun 1.5.0 was seen to read them, so
 * that whatever is asked for through one is looked at as if it were written out.
 */

/** The lines of each catalog by its name; "default" for the one without. */
export type Catalogs = ReadonlyMap<string, Readonly<Record<string, string>>>;

const DEFAULT = "default";

/** The catalog a version asks, by its name; bun leaves out the space around it. */
export const catalogAsked = (spec: string): string | undefined => {
  const name = /^[\t-\r ]*catalog:(.*)$/s.exec(spec)?.[1];
  return name === undefined ? undefined : name.replace(/^[\t-\r ]+|[\t-\r ]+$/g, "") || DEFAULT;
};

/** What `spec` asks for `name`: itself, or what its catalog has; undefined where that has none. */
export const writtenOut = (catalogs: Catalogs, name: string, spec: string): string | undefined => {
  const asked = catalogAsked(spec);
  if (asked === undefined) return spec;
  const lines = catalogs.get(asked);
  const line = lines !== undefined && Object.hasOwn(lines, name) ? lines[name]! : undefined;
  // Bun does not go on from one to another either.
  return line === undefined || catalogAsked(line) !== undefined ? undefined : line;
};

const isLines = (value: unknown): value is Readonly<Record<string, string>> =>
  isTable(value) && Object.values(value).every((line) => typeof line === "string");

/** The catalogs in the `catalog` and `catalogs` of a table, or why they are none. */
export const catalogsIn = (holder: Table): Catalogs | string => {
  const { catalog, catalogs } = holder;
  if (catalog !== undefined && !isLines(catalog)) return "its catalog is not a table of versions";
  if (catalogs !== undefined && !isTable(catalogs)) {
    return "its catalogs is not a table of catalogs";
  }
  const found = new Map<string, Readonly<Record<string, string>>>();
  const main: Array<readonly [string, Readonly<Record<string, string>>]> =
    catalog === undefined ? [] : [["catalog", catalog]];
  for (const [name, lines] of Object.entries(catalogs ?? {})) {
    const called = name === "" ? 'catalogs[""]' : `catalogs.${name}`;
    if (!isLines(lines)) return `its ${called} is not a table of versions`;
    // Bun has three words for one catalog.
    if (name === "" || name === DEFAULT) main.push([called, lines]);
    else found.set(name, lines);
  }
  for (const [at, [called, lines]] of main.entries()) {
    for (const [other, more] of main.slice(at + 1)) {
      const twice = Object.keys(lines).find((name) => Object.hasOwn(more, name));
      if (twice !== undefined) {
        return `its ${called} and ${other} both have ${JSON.stringify(twice)}`;
      }
    }
  }
  if (main.length === 0) return found;
  return found.set(DEFAULT, Object.fromEntries(main.flatMap(([, lines]) => Object.entries(lines))));
};

/**
 * Where the top package.json has its catalogs: with either in `workspaces`, there alone; and
 * nowhere without `workspaces`.
 */
export const catalogHolder = (top: Table): Table => {
  const { workspaces } = top;
  if (workspaces === undefined) return {};
  const isThere =
    isTable(workspaces) &&
    (Object.hasOwn(workspaces, "catalog") || Object.hasOwn(workspaces, "catalogs"));
  return isThere ? workspaces : top;
};

/** What a catalog is called in a package.json. */
export const catalogField = (name: string) =>
  name === DEFAULT ? ("catalog" as const) : (`catalogs.${name}` as const);

interface Override {
  /** As it is written; "." is the package it is under. */
  readonly key: string;
  readonly name: string;
  readonly spec: string;
}

/** Every version in `overrides`, at any depth, or undefined where it is no table of them. */
export const overridesIn = (value: unknown, under = ""): ReadonlyArray<Override> | undefined => {
  if (!isTable(value)) return undefined;
  const found: Array<Override> = [];
  for (const [key, spec] of Object.entries(value)) {
    // "is-odd@^3": of those versions alone.
    const name = key === "." ? under : key.replace(/(.)@.*$/s, "$1");
    if (typeof spec === "string") {
      found.push({ key, name, spec });
      continue;
    }
    const inner = overridesIn(spec, name);
    if (inner === undefined) return undefined;
    found.push(...inner);
  }
  return found;
};
