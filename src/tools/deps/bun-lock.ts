import {
  catalogAsked,
  catalogField,
  type Catalogs,
  catalogsIn,
  overridesIn,
  writtenOut,
} from "./catalog.ts";
import { foldName, isPackageName } from "./names.ts";
import { DEPENDENCY_FIELDS } from "./manager.ts";
import { isTable, readStrictJson, type Table } from "./strict-json.ts";

/*
 * What of a bun.lock is let near the network and the checks (docs/design/deps-store.md §12-8, 2).
 * Bun puts what a line's address gives into its store under the line's name and version, without
 * a word (§12-7): so no line may have an address, every one has the sha512 of a tarball the
 * public registry has under that very name, and a form not known here is refused.
 */

interface LockedPackage {
  /** Where it is in the lock: its name, after those of the packages it is under. */
  readonly key: string;
  /** Its name in the registry; not the key's, where another name was given it. */
  readonly name: string;
  readonly version: string;
}

interface BunLock {
  /** The folder of each workspace, "" for the top, and its name where it has one. */
  readonly workspaces: ReadonlyArray<{ readonly path: string; readonly name?: string }>;
  readonly packages: ReadonlyArray<LockedPackage>;
}

class Refused extends Error {}
const refuse = (why: string): never => {
  throw new Refused(why);
};

const PARTS = new Set([
  "lockfileVersion",
  "configVersion",
  "workspaces",
  "trustedDependencies",
  "overrides",
  "catalog",
  "catalogs",
  "packages",
]);
const VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;

const isText = (value: unknown): value is string => typeof value === "string";
const isTexts = (value: unknown): boolean => Array.isArray(value) && value.every(isText);
const isTextTable = (value: unknown): boolean =>
  isTable(value) && Object.values(value).every(isText);
/** A path that stays in its folder, as every system reads it. */
const isPlainPath = (path: string): boolean =>
  !/[^ -[\]-\uffff]/.test(path) &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
const isInside = (path: unknown): boolean =>
  isText(path) && isPlainPath(path.startsWith("./") ? path.slice(2) : path);
const isProgram = (bin: unknown): boolean =>
  isTable(bin)
    ? Object.entries(bin).every(
        ([name, path]) => isPlainPath(name) && !name.includes("/") && isInside(path),
      )
    : isInside(bin);
const isSystem = (value: unknown): boolean => isText(value) || isTexts(value);
const isFlag = (value: unknown): boolean => typeof value === "boolean";

const ASKS = {
  dependencies: isTextTable,
  devDependencies: isTextTable,
  optionalDependencies: isTextTable,
  peerDependencies: isTextTable,
  optionalPeers: isTexts,
  bin: isProgram,
  binDir: isInside,
};
type Known = Readonly<Record<string, (value: unknown) => boolean>>;
const WORKSPACE: Known = { ...ASKS, name: isText, version: isText };
const DETAILS: Known = {
  ...ASKS,
  os: isSystem,
  cpu: isSystem,
  libc: isSystem,
  hasInstallScript: isFlag,
  bundled: isFlag,
};
const isKnown = (value: Table, known: Known): boolean =>
  Object.entries(value).every(([name, of]) => Object.hasOwn(known, name) && known[name]!(of));

/** The names in a key, the last the package's own: "a/@b/c" is a, then @b/c. */
const namesIn = (key: string): ReadonlyArray<string> => key.match(/@[^/]*\/[^/]*|[^/]+/g) ?? [];

/** The package a version asks for where it names another than its own ("npm:left-pad@1.3.0"). */
export const targetOf = (spec: string): string | undefined =>
  /^npm:(@?[^@]+)(?:@|$)/.exec(spec)?.[1];

type Line =
  | { readonly kind: "npm"; readonly name: string; readonly version: string; readonly info: Table }
  | { readonly kind: "workspace"; readonly name: string };

const lineOf = (key: string, line: unknown, workspaces: ReadonlyMap<string, Table>): Line => {
  const at = `package ${JSON.stringify(key)}`;
  const names = namesIn(key);
  if (key === "" || names.join("/") !== key || !names.every(isPackageName)) {
    refuse(`${at} is under a name that is not plain`);
  }
  const unknown = () => refuse(`${at} is of no form known here`);
  const [ident, address, info, hash] = Array.isArray(line) ? (line as ReadonlyArray<unknown>) : [];
  if (!isText(ident)) return unknown();
  const cut = ident.indexOf("@", 1);
  const name = ident.slice(0, cut);
  const version = ident.slice(cut + 1);
  const size = (line as ReadonlyArray<unknown>).length;
  if (size === 1 && version.startsWith("workspace:")) {
    const path = version.slice("workspace:".length);
    const isIt = path !== "" && workspaces.get(path)?.["name"] === name && names.at(-1) === name;
    return isIt ? { kind: "workspace", name } : unknown();
  }
  if (cut === -1 || !isPackageName(name) || !VERSION.test(version)) return unknown();
  if (size !== 4 || !isText(address) || !isTable(info)) return unknown();
  if (address !== "") refuse(`${at} names an address of its own`);
  if (!isText(hash) || !SHA512.test(hash)) refuse(`${at} has no sha512`);
  if (!isKnown(info, DETAILS)) {
    refuse(`${at} has a detail that is not known here, or a program outside of it`);
  }
  return { kind: "npm", name, version, info };
};

const workspacesOf = (value: unknown): ReadonlyMap<string, Table> => {
  if (!isTable(value)) return refuse('its part "workspaces" is not an object');
  const found = new Map<string, Table>();
  for (const [path, workspace] of Object.entries(value)) {
    const at = `workspace ${JSON.stringify(path)}`;
    const plain =
      path === "" ||
      (isPlainPath(path) && path.split("/").every((part) => foldName(part) !== "node_modules"));
    if (!plain) refuse(`${at} is not a plain path`);
    if (!isTable(workspace) || !isKnown(workspace, WORKSPACE)) {
      return refuse(`${at} is of no form known here`);
    }
    found.set(path, workspace);
  }
  if (!found.has("")) refuse("it has no workspace at the top");
  return found;
};

/** The key a name is found under by who asks from `under`: the asker's own copies are nearest. */
const nearest = (
  lines: ReadonlyMap<string, Line>,
  under: ReadonlyArray<string>,
  name: string,
): string | undefined =>
  Array.from({ length: under.length + 1 }, (_, up) =>
    [...under.slice(0, under.length - up), name].join("/"),
  ).find((key) => lines.has(key));

/** What a workspace is under: itself, but for the top. */
const placeOf = (path: string, { name }: Table): ReadonlyArray<string> =>
  path === "" || name === undefined ? [] : [name as string];

const lacks = (who: string, name: string) =>
  `${who} asks a catalog for ${JSON.stringify(name)}, which it does not have`;

/** What the overrides make of each name, wherever it is asked for. */
const overridesOf = (
  value: unknown,
  catalogs: Catalogs,
): ReadonlyMap<string, ReadonlySet<string>> => {
  const targets = new Map<string, Set<string>>();
  const given = overridesIn(value) ?? refuse('its part "overrides" is not a table of versions');
  for (const { key, name, spec } of given) {
    const meant = writtenOut(catalogs, name, spec) ?? refuse(lacks("an override", name));
    targets.set(key, (targets.get(key) ?? new Set()).add(targetOf(meant) ?? key));
  }
  return targets;
};

/** A workspace with all it asks of a catalog written out. */
const withoutCatalogs = (path: string, workspace: Table, catalogs: Catalogs): Table => {
  const out = { ...workspace };
  for (const field of DEPENDENCY_FIELDS) {
    if (workspace[field] === undefined) continue;
    out[field] = Object.fromEntries(
      Object.entries(workspace[field] as Record<string, string>).map(([name, spec]) => [
        name,
        writtenOut(catalogs, name, spec) ?? refuse(lacks(JSON.stringify(path), name)),
      ]),
    );
  }
  return out;
};

/**
 * Every package is what was asked for under its name: another's only where the asking says so
 * ("npm:"), a workspace's only for "workspace:" or where no one asked. What a peer gets is
 * whatever is there, so a peer asks for nothing here.
 */
const checkAsked = (
  workspaces: ReadonlyMap<string, Table>,
  lines: ReadonlyMap<string, Line>,
  overrides: ReadonlyMap<string, ReadonlySet<string>>,
) => {
  const asked = new Set<string>();
  /** `under`: the names the asker is under, itself last. */
  const asks = (who: string, under: ReadonlyArray<string>, info: Table) => {
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"] as const) {
      for (const [name, spec] of Object.entries((info[field] ?? {}) as Record<string, string>)) {
        const key = nearest(lines, under, name);
        if (key === undefined) {
          if (field === "optionalDependencies") continue;
          refuse(`${JSON.stringify(who)} asks for ${JSON.stringify(name)}, which it does not have`);
        }
        const line = lines.get(key!)!;
        const at = `package ${JSON.stringify(key)}`;
        asked.add(key!);
        if (line.kind === "workspace") {
          if (!spec.startsWith("workspace:")) {
            refuse(`${at} is a workspace, which ${JSON.stringify(who)} did not ask for`);
          }
        } else if (spec.startsWith("workspace:")) {
          refuse(`${at} is no workspace, which ${JSON.stringify(who)} asked for`);
        } else if (
          line.name !== (targetOf(spec) ?? name) &&
          overrides.get(name)?.has(line.name) !== true
        ) {
          refuse(`${at} is ${line.name}, which ${JSON.stringify(who)} did not ask for`);
        }
      }
    }
  };
  for (const [path, workspace] of workspaces) {
    asks(path, placeOf(path, workspace), workspace);
  }
  for (const [key, line] of lines) if (line.kind === "npm") asks(key, namesIn(key), line.info);
  for (const [key, line] of lines) {
    if (line.kind === "npm" && line.name !== namesIn(key).at(-1) && !asked.has(key)) {
      refuse(`package ${JSON.stringify(key)} is ${line.name}, which nothing asked for`);
    }
  }
};

interface Parts {
  /** As they are written, what they ask of a catalog too. */
  readonly workspaces: ReadonlyMap<string, Table>;
  readonly lines: ReadonlyMap<string, Line>;
  readonly catalogs: Catalogs;
  readonly overrides: unknown;
}

const read = (text: string): Parts => {
  const json = readStrictJson(text, { trailingCommas: true });
  if ("why" in json) return refuse(json.why);
  const lock = json.value;
  if (!isTable(lock)) return refuse("it is not an object");
  // The three say the same in the same words (deps-store.md §19): from 2 on bun refuses what is
  // refused here in all of them, and 3 has overrides within others. Bun keeps the one it read.
  for (const [part, versions] of [
    ["lockfileVersion", [1, 2, 3]],
    ["configVersion", [1]],
  ] as const) {
    if (!versions.some((version) => version === lock[part]))
      refuse(`${part} ${JSON.stringify(lock[part])} is not known`);
  }
  const odd = Object.keys(lock).find((part) => !PARTS.has(part));
  if (odd !== undefined) refuse(`its part ${JSON.stringify(odd)} is not supported`);
  if (lock["trustedDependencies"] !== undefined && !isTexts(lock["trustedDependencies"])) {
    refuse('its part "trustedDependencies" is not a list of names');
  }
  const workspaces = workspacesOf(lock["workspaces"]);
  const catalogs = catalogsIn(lock);
  if (typeof catalogs === "string") return refuse(catalogs);
  const overrides = lock["overrides"] === undefined ? {} : lock["overrides"];
  const targets = overridesOf(overrides, catalogs);
  const packages = lock["packages"];
  if (!isTable(packages)) return refuse('its part "packages" is not an object');
  const lines = new Map(
    Object.entries(packages).map(([key, line]) => [key, lineOf(key, line, workspaces)]),
  );
  const folded = new Set<string>();
  for (const key of lines.keys()) {
    const name = foldName(key);
    if (folded.has(name)) {
      refuse(`package ${JSON.stringify(key)} is under a name a disk may take for another's`);
    }
    folded.add(name);
  }
  const meant = new Map(
    [...workspaces].map(([path, one]) => [path, withoutCatalogs(path, one, catalogs)]),
  );
  checkAsked(meant, lines, targets);
  return { workspaces, lines, catalogs, overrides };
};

/** What is in a bun.lock, or why nothing may be fetched or installed by it. */
export const checkBunLock = (text: string): BunLock | { readonly why: string } => {
  let parts: Parts;
  try {
    parts = read(text);
  } catch (error) {
    if (error instanceof Refused) return { why: error.message };
    throw error;
  }
  const { workspaces, lines } = parts;
  return {
    workspaces: [...workspaces].map(([path, { name }]) => ({
      path,
      ...(name === undefined ? {} : { name: name as string }),
    })),
    packages: [...lines].flatMap(([key, line]) =>
      line.kind === "npm" ? [{ key, name: line.name, version: line.version }] : [],
    ),
  };
};

/** The catalogs of a lock `checkBunLock` took. */
export const lockedCatalogs = (text: string): Catalogs => read(text).catalogs;

/**
 * Who asks the catalog `field` ("catalog", "catalogs.x") of such a lock for `name`: the
 * package.json of each workspace that does, and "overrides".
 */
export const catalogUsers = (text: string, field: string, name: string): ReadonlyArray<string> => {
  const { workspaces, overrides } = read(text);
  const isIt = (spec: unknown): boolean => {
    const asked = isText(spec) ? catalogAsked(spec) : undefined;
    return asked !== undefined && catalogField(asked) === field;
  };
  const users = [...workspaces].flatMap(([path, info]) =>
    DEPENDENCY_FIELDS.some((one) => isIt(((info[one] ?? {}) as Table)[name]))
      ? [path === "" ? "package.json" : `${path}/package.json`]
      : [],
  );
  const isOverride = overridesIn(overrides)!.some((one) => one.name === name && isIt(one.spec));
  return isOverride ? [...users, "overrides"] : users;
};

/** What one of those who ask in a lock gets by one name. */
interface Gets {
  /** The package.json of a workspace; none for a package. */
  readonly path?: string;
  /** Each as "name@version": several for a package that is there several times. */
  readonly idents: ReadonlySet<string>;
}

/** What each workspace and package of a lock `checkBunLock` took gets by each name it asks for. */
export const whatEachGets = (text: string): ReadonlyMap<string, Gets> => {
  const { workspaces, lines } = read(text);
  const found = new Map<string, Gets>();
  const take = (who: string, under: ReadonlyArray<string>, info: Table, path?: string) => {
    for (const name of DEPENDENCY_FIELDS.flatMap((field) => Object.keys(info[field] ?? {}))) {
      const line = lines.get(nearest(lines, under, name) ?? "");
      if (line?.kind !== "npm") continue;
      const id = JSON.stringify([who, name]);
      const idents = new Set(found.get(id)?.idents).add(`${line.name}@${line.version}`);
      found.set(id, { idents, ...(path === undefined ? {} : { path }) });
    }
  };
  for (const [path, info] of workspaces) {
    const manifest = path === "" ? "package.json" : `${path}/package.json`;
    take(manifest, placeOf(path, info), info, manifest);
  }
  for (const [key, line] of lines) {
    if (line.kind === "npm") take(`${line.name}@${line.version}`, namesIn(key), line.info);
  }
  return found;
};

/** The system packages are installed on, in npm's words; `libc` on Linux alone. */
interface System {
  readonly os: string;
  readonly cpu: string;
  readonly libc?: string;
}

/** Whether a package that names `systems` ("!x": any but x) is for `mine`. */
const suits = (systems: unknown, mine: string | undefined): boolean => {
  if (!isSystem(systems)) return true;
  const list = [systems].flat() as ReadonlyArray<string>;
  const named = list.filter((name) => !name.startsWith("!"));
  if (mine === undefined) return named.length === 0;
  return !list.includes(`!${mine}`) && (named.length === 0 || named.includes(mine));
};

/**
 * The packages bun fetches on `system` for a lock `checkBunLock` took, each once: what the
 * workspaces ask for, and what those ask for in turn. One for another system is left out with all
 * that it alone asks for, and so is one inside another's tarball; and with `omitsPeers`, what only
 * a peer asks for.
 */
export const neededPackages = (
  text: string,
  system: System,
  omitsPeers = false,
): ReadonlyArray<{ readonly name: string; readonly version: string }> => {
  const { workspaces, lines } = read(text);
  const fields = DEPENDENCY_FIELDS.filter((field) => !omitsPeers || field !== "peerDependencies");
  const seen = new Set<string>();
  const needed = new Map<string, { readonly name: string; readonly version: string }>();
  const open = [...workspaces].map(([path, info]) => ({ under: placeOf(path, info), info }));
  for (let at = open.shift(); at !== undefined; at = open.shift()) {
    for (const name of fields.flatMap((field) => Object.keys(at!.info[field] ?? {}))) {
      const key = nearest(lines, at.under, name);
      if (key === undefined || seen.has(key)) continue;
      seen.add(key);
      const line = lines.get(key)!;
      if (line.kind === "workspace") continue;
      const { info, version } = line;
      const isForIt =
        suits(info["os"], system.os) &&
        suits(info["cpu"], system.cpu) &&
        suits(info["libc"], system.libc);
      if (!isForIt) continue;
      if (info["bundled"] !== true) {
        needed.set(`${line.name}@${version}`, { name: line.name, version });
      }
      open.push({ under: namesIn(key), info });
    }
  }
  return [...needed.values()];
};

/**
 * Where the program `name` lies in the node_modules of a lock, if one package alone that the top
 * workspace itself asks for has a program of that name: for a command to be written by its path.
 */
export const programPath = (text: string, name: string): string | undefined => {
  if ("why" in checkBunLock(text)) return undefined;
  const { workspaces, lines } = read(text);
  const top = workspaces.get("")!;
  const asked = new Set(DEPENDENCY_FIELDS.flatMap((field) => Object.keys(top[field] ?? {})));
  const found = [...asked].flatMap((key) => {
    const line = lines.get(key);
    if (line?.kind !== "npm") return [];
    const { bin } = line.info;
    // One given as a path alone has the package's own name, without its scope.
    const path = isTable(bin) ? bin[name] : line.name.split("/").at(-1) === name ? bin : undefined;
    return isText(path) ? [`node_modules/${key}/${path.replace(/^\.\//, "")}`] : [];
  });
  return found.length === 1 ? found[0] : undefined;
};
