import { posix } from "node:path";
import {
  catalogAsked,
  catalogField,
  catalogHolder,
  type Catalogs,
  catalogsIn,
  overridesIn,
  writtenOut,
} from "./catalog.ts";
import { DEPENDENCY_FIELDS, isLockfileName } from "./manager.ts";
import { foldName, isPackageName } from "./names.ts";
import { isTable, readStrictJson, type Table } from "./strict-json.ts";

/*
 * What an AI changed of a repository's dependencies, and whether the factory may install it by
 * itself (docs/design/deps-store.md §12-8, 5): a plain name with a range of versions, added,
 * changed or taken away. Whatever else decides what is installed, or from where, goes back to
 * the AI. The lockfile is not looked at: only the factory writes it.
 */

/** The manifests of a tree (`isManifestPath`) by their path; null for one that is no file. */
export type Manifests = ReadonlyMap<string, string | null>;

export interface DependencyChange {
  readonly path: string;
  /** Of the top package.json also a catalog, wherever in it bun reads that. */
  readonly field: (typeof DEPENDENCY_FIELDS)[number] | ReturnType<typeof catalogField>;
  readonly name: string;
  readonly from?: string;
  readonly to?: string;
}

type DependencyChanges =
  | { readonly kind: "none" }
  | { readonly kind: "installable"; readonly changes: ReadonlyArray<DependencyChange> }
  | { readonly kind: "refused"; readonly reasons: ReadonlyArray<string> };

const MANIFEST = "package.json";
/** The package manager's settings: where packages come from, and how old they must be. */
export const SETTINGS: ReadonlyArray<string> = ["bunfig.toml", ".bunfig.toml", ".npmrc"];

/** Every file `dependencyChanges` must be given, in any spelling a disk may take for it. */
export const isManifestPath = (path: string): boolean => {
  const name = foldName(posix.basename(path));
  return name === MANIFEST || SETTINGS.includes(name) || isLockfileName(name);
};

/** The fields of a package.json that decide how all of it is installed. */
const DECIDING = [
  "name",
  "workspaces",
  "overrides",
  "resolutions",
  "patchedDependencies",
  "trustedDependencies",
  "catalog",
  "catalogs",
  "packageManager",
  "bundledDependencies",
  "bundleDependencies",
  "peerDependenciesMeta",
];

const PART = String.raw`(?:\d+|[xX*])`;
const PARTIAL = String.raw`v?${PART}(?:\.${PART}(?:\.${PART}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)?)?`;
const COMPARED = String.raw`(?:[\^~=]|[<>]=?)? *${PARTIAL}`;
const RANGE = String.raw`(?:${PARTIAL} - ${PARTIAL}|${COMPARED}(?: +${COMPARED})*)`;
const RANGES = new RegExp(String.raw`^${RANGE}(?: *\|\| *${RANGE})*$`);

/** Text longer than any range; the pattern above is only ever run on less. */
const MAX_RANGE = 256;
export const isRange = (spec: unknown): boolean =>
  typeof spec === "string" && spec.length <= MAX_RANGE && RANGES.test(spec);

/** The value with every table's names in order, as text. */
const sorted = (value: unknown): string =>
  JSON.stringify(value, (_, part: unknown) =>
    isTable(part)
      ? Object.fromEntries(Object.entries(part).toSorted(([a], [b]) => (a < b ? -1 : 1)))
      : part,
  ) ?? "";

const readManifest = (text: string): Table | string => {
  const read = readStrictJson(text);
  if ("why" in read) return read.why;
  return isTable(read.value) ? read.value : "not an object";
};

/**
 * Whether a folder is one of the workspaces the top package.json names. Its exceptions ("!…")
 * are not heeded, and a list that is none takes every folder in: too many rather than too few.
 */
const workspaceTest = (top: Table): ((dir: string) => boolean) => {
  const given = top["workspaces"];
  if (given === undefined) return () => false;
  const list: unknown = isTable(given) ? given["packages"] : given;
  if (!Array.isArray(list) || !list.every((item) => typeof item === "string")) return () => true;
  const patterns = list.map((item) => posix.normalize(foldName(item)).replace(/\/$/, ""));
  return (dir) => patterns.some((pattern) => posix.matchesGlob(foldName(dir), pattern));
};

const wordOf = (spec: unknown) => (typeof spec === "string" ? spec : sorted(spec));
const dirOf = (path: string) => posix.dirname(path);

const isDependency = (field: string): boolean => DEPENDENCY_FIELDS.some((one) => one === field);

/** The top package.json without its catalogs, which are compared line by line. */
const besidesCatalogs = (top: Table): Table => {
  const { catalog: _, catalogs: __, workspaces, ...rest } = top;
  if (!isTable(workspaces)) return { ...rest, workspaces };
  const { catalog: _inner, catalogs: __inner, ...others } = workspaces;
  return { ...rest, workspaces: others };
};

/** What a package.json asks of a catalog: in which field, and for what. */
const askedOfCatalogs = (manifest: Table) =>
  [
    ...DEPENDENCY_FIELDS.flatMap((field) => {
      const asked = manifest[field];
      return Object.entries(isTable(asked) ? asked : {}).map(([name, spec]) => ({
        field,
        name,
        spec,
      }));
    }),
    ...["overrides", "resolutions"].flatMap((field) =>
      (overridesIn(manifest[field]) ?? []).map(({ name, spec }) => ({ field, name, spec })),
    ),
  ].flatMap(({ field, name, spec }) =>
    typeof spec === "string" && catalogAsked(spec) !== undefined ? [{ field, name, spec }] : [],
  );

/** The changes to one package.json's own words, and what of them may not be installed. */
const compare = (
  path: string,
  from: Table,
  to: Table,
  workspaceNames: ReadonlySet<string>,
  catalogs: Record<"from" | "to", Catalogs>,
) => {
  const isTop = path === MANIFEST;
  const [had, has] = isTop ? [besidesCatalogs(from), besidesCatalogs(to)] : [from, to];
  const reasons = DECIDING.filter((field) => sorted(had[field]) !== sorted(has[field])).map(
    (field) => `${path}: ${field} changed`,
  );
  const changes: Array<DependencyChange> = [];
  const tables: ReadonlyArray<readonly [DependencyChange["field"], unknown, unknown]> = [
    ...DEPENDENCY_FIELDS.map((field) => [field, from[field], to[field]] as const),
    ...(isTop ? [...new Set([...catalogs.from.keys(), ...catalogs.to.keys()])].toSorted() : []).map(
      (name) => [catalogField(name), catalogs.from.get(name), catalogs.to.get(name)] as const,
    ),
  ];
  for (const [field, before = {}, after = {}] of tables) {
    if (sorted(before) === sorted(after)) continue;
    if (!isTable(before) || !isTable(after)) {
      reasons.push(`${path}: ${field} is not a table`);
      continue;
    }
    const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].toSorted();
    for (const name of names) {
      const had = Object.hasOwn(before, name) ? before[name] : undefined;
      const has = Object.hasOwn(after, name) ? after[name] : undefined;
      if (sorted(had) === sorted(has)) continue;
      if (has !== undefined) {
        const what = `${path}: ${field} ${JSON.stringify(name)}`;
        // What a catalog has is the base's own or, changed, a range: looked at as its own line.
        const isAsked =
          isDependency(field) && typeof has === "string" && catalogAsked(has) !== undefined;
        const isPlain =
          isPackageName(name) && name === name.toLowerCase() && (isAsked || isRange(has));
        if (!isPlain) reasons.push(`${what} is not a plain range of versions`);
        else if (workspaceNames.has(foldName(name)))
          reasons.push(`${what} is the name of a workspace`);
      }
      changes.push({
        path,
        field,
        name,
        ...(had === undefined ? {} : { from: wordOf(had) }),
        ...(has === undefined ? {} : { to: wordOf(has) }),
      });
    }
  }
  return { reasons, changes };
};

export const dependencyChanges = (base: Manifests, next: Manifests): DependencyChanges => {
  const refused = (reasons: ReadonlyArray<string>): DependencyChanges => ({
    kind: "refused",
    reasons,
  });
  const top = readManifest(base.get(MANIFEST) ?? "{}");
  if (typeof top === "string") return refused([`${MANIFEST} of the base: ${top}`]);
  const inWorkspaces = workspaceTest(top);
  const isWorkspace = (path: string) => path === MANIFEST || inWorkspaces(dirOf(path));
  const reasons: Array<string> = [];
  const changes: Array<DependencyChange> = [];
  const paths = [...new Set([...base.keys(), ...next.keys()])].toSorted();
  const manifests: Array<{ readonly path: string; readonly from: Table; readonly to: Table }> = [];
  for (const path of paths) {
    const before = base.get(path) ?? undefined;
    const after = next.get(path) ?? undefined;
    const same = before === after && base.has(path) === next.has(path);
    const name = foldName(posix.basename(path));
    if (SETTINGS.includes(name)) {
      if (base.get(path) === null || next.get(path) === null) {
        // What it says is not known, so neither is whether it changed.
        reasons.push(`${path} is not a file that can be read`);
      } else if (!same) reasons.push(`${path} changed`);
    } else if (name !== MANIFEST) {
      if (!same && !path.includes("/") && path !== "bun.lock") reasons.push(`${path} changed`);
    } else if (isWorkspace(path)) {
      if (posix.basename(path) !== MANIFEST) {
        if (!same) reasons.push(`${path} is not the name of a package.json, letter for letter`);
      } else if (before !== undefined && after === undefined) {
        reasons.push(`${path}: a workspace was taken away`);
      } else if (before === undefined && !same) {
        reasons.push(`${path}: a workspace was added`);
      } else if (before !== undefined && after !== undefined) {
        const from = readManifest(before);
        const to = readManifest(after);
        if (typeof from === "string") {
          if (!same) reasons.push(`${path} of the base: ${from}`);
        } else if (typeof to === "string") reasons.push(`${path}: ${to}`);
        else manifests.push({ path, from, to });
      }
    }
  }
  const names = new Set(
    manifests.flatMap(({ from: { name } }) => (typeof name === "string" ? [foldName(name)] : [])),
  );
  const topAfter = manifests.find(({ path }) => path === MANIFEST)?.to ?? top;
  const [had, has] = [catalogsIn(catalogHolder(top)), catalogsIn(catalogHolder(topAfter))];
  // The base's own fault is told by its lockfile, which cannot have it either.
  if (typeof has === "string" && has !== had) reasons.push(`${MANIFEST}: ${has}`);
  const catalogs = {
    from: typeof had === "string" ? new Map() : had,
    to: typeof has === "string" ? new Map() : has,
  };
  for (const { path, from, to } of manifests) {
    const found = compare(path, from, to, names, catalogs);
    reasons.push(...found.reasons);
    changes.push(...found.changes);
    if (typeof has === "string") continue;
    const before = new Set(
      askedOfCatalogs(from)
        .filter(({ name, spec }) => writtenOut(catalogs.from, name, spec) === undefined)
        .map((asked) => sorted(asked)),
    );
    // Bun has no word on a peer, or an optional one, that its catalog lacks.
    for (const asked of askedOfCatalogs(to)) {
      const { field, name, spec } = asked;
      if (writtenOut(has, name, spec) !== undefined || before.has(sorted(asked))) continue;
      const why =
        topAfter["workspaces"] === undefined
          ? 'but bun reads no catalog where the top package.json has no "workspaces": write the version itself'
          : "which it does not have";
      reasons.push(`${path}: ${field} asks a catalog for ${JSON.stringify(name)}, ${why}`);
    }
  }
  if (reasons.length > 0) return refused(reasons);
  return changes.length === 0 ? { kind: "none" } : { kind: "installable", changes };
};
