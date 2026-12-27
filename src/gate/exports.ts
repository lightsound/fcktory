/**
 * What a module shows its users, read with yuku: each export with its declaration, without layout,
 * function bodies and private members, and with every top-level declaration it names, over any number
 * of steps. Whatever cannot be read with certainty (syntax errors, limits, CommonJS) is `uninspected`.
 *
 * Not seen: the type of a function that declares none, and what another module exports.
 */

import { parse, type ParseOptions } from "yuku";

export interface PublicExportChange {
  readonly path: string;
  readonly name: string;
  readonly change: "added" | "removed" | "signature_changed";
}

/** The parts of a syntax node that are looked at here; the rest is only written out. */
interface Node {
  readonly type: string;
  readonly name?: string;
  readonly value?: unknown;
  readonly accessibility?: string;
  readonly computed?: boolean;
  readonly declare?: boolean;
  readonly kind?: string;
  readonly exportKind?: string;
  readonly importKind?: string;
  readonly params?: unknown;
  readonly id?: Node | null;
  readonly key?: Node;
  readonly left?: Node;
  readonly local?: Node;
  readonly object?: Node;
  readonly argument?: Node;
  readonly exported?: Node | null;
  readonly source?: Node | null;
  readonly declaration?: Node | null;
  readonly declarations?: ReadonlyArray<Node>;
  readonly specifiers?: ReadonlyArray<Node>;
  readonly properties?: ReadonlyArray<Node>;
  readonly elements?: ReadonlyArray<Node | null>;
}

/** A name, and the node that says what it stands for. */
type Named = readonly [name: string, node: Node];

/** Signatures of one module, in characters; past it, names lead to each other too often to follow. */
const MAX_SIGNATURES = 1 << 26;

/** Whether `path` is a JS/TS source or declaration file whose exports should be inspected. */
export const isExportInspectablePath = (path: string): boolean => /\.(?:[cm]?[jt]sx?)$/i.test(path);

const languageOf = (path: string): ParseOptions["lang"] => {
  if (/\.d\.[cm]?ts$/i.test(path)) return "dts";
  if (/\.tsx$/i.test(path)) return "tsx";
  return /\.[cm]?jsx?$/i.test(path) ? "jsx" : "ts";
};

const isPrivate = (member: Node): boolean =>
  member.type === "StaticBlock" ||
  member.accessibility === "private" ||
  member.key?.type === "PrivateIdentifier";

/** `value` as `JSON.stringify` should write it: no layout, function bodies or private members. */
const shown = (owner: Node, key: string, value: unknown): unknown => {
  if (key === "start" || key === "end" || typeof value === "bigint") return undefined;
  if (key === "raw") return typeof owner.value === "string" ? undefined : value;
  // Whether an arrow's body is an expression.
  if (key === "expression" && typeof value === "boolean") return undefined;
  if (key !== "body") return value;
  // `a => b => c` shows the parameters of both.
  if (Array.isArray(owner.params))
    return (value as Node | null)?.type === "ArrowFunctionExpression" ? value : undefined;
  return owner.type === "ClassBody"
    ? (value as ReadonlyArray<Node>).filter((member) => !isPrivate(member))
    : value;
};

/** `a.name` and `{ name: 1 }` use no variable called `name`. */
const isLabel = (owner: Node, key: string): boolean =>
  (key === "key" || key === "property") && owner.computed !== true;

/** The text of a node as its users see it, and the names it uses. */
const describe = (node: Node): { readonly text: string; readonly uses: ReadonlySet<string> } => {
  const uses = new Set<string>();
  const text = JSON.stringify(node, function (this: Node, key, value: unknown) {
    const { type, name } = (value ?? {}) as Partial<Node>;
    if (type === "Identifier" && name !== undefined && !isLabel(this, key)) uses.add(name);
    return shown(this, key, value);
  });
  return { text, uses };
};

const nameOf = (node: Node): string => String(node.type === "Literal" ? node.value : node.name);

/** The names a pattern binds. */
const boundNames = (node: Node | null | undefined): ReadonlyArray<string> => {
  if (!node) return [];
  if (node.elements) return node.elements.flatMap(boundNames);
  if (node.properties)
    return node.properties.flatMap((item) => boundNames((item.value as Node) ?? item));
  const inner = node.left ?? node.argument;
  return inner ? boundNames(inner) : [nameOf(node)];
};

/** The names a top-level statement declares. */
const declared = (node: Node): ReadonlyArray<Named> => {
  if (node.declaration) return declared(node.declaration);
  if (node.type === "VariableDeclaration")
    return node.declarations!.flatMap((item) =>
      boundNames(item.id).map((name): Named => [name, { ...item, kind: node.kind! }]),
    );
  if (node.type === "ImportDeclaration")
    return node.specifiers!.map((item) => [item.local!.name!, { ...item, source: node.source! }]);
  return node.id ? [[boundNames(node.id)[0]!, node]] : [];
};

const exported = (node: Node): ReadonlyArray<Named> => {
  switch (node.type) {
    case "ExportNamedDeclaration":
      return [
        ...declared(node),
        ...node.specifiers!.map((item): Named => [
          nameOf(item.exported!),
          { ...item, kind: node.exportKind!, source: node.source ?? null },
        ]),
      ];
    case "ExportDefaultDeclaration":
      return [["default", node]];
    case "ExportAllDeclaration":
      return [[node.exported ? nameOf(node.exported) : `* from ${nameOf(node.source!)}`, node]];
    case "TSExportAssignment":
      return [["export=", node]];
    case "TSNamespaceExportDeclaration":
      return [[`as namespace ${nameOf(node.id!)}`, node]];
    case "TSModuleDeclaration":
      if (node.kind === "global") return [["global", node]];
      return node.id!.type === "Literal" ? [[`module:${nameOf(node.id!)}`, node]] : [];
    default:
      return [];
  }
};

/** CommonJS makes its exports as it runs, in more ways than can be read. */
const isCommonJs = (path: string, body: ReadonlyArray<Node>): boolean => {
  if (/\.c[jt]s$/i.test(path) && !/\.d\.cts$/i.test(path)) return true;
  let found = false;
  JSON.stringify(body, function (this: Node, key, value: unknown) {
    const { type, name } = (value ?? {}) as Partial<Node>;
    found ||= type === "Identifier" && /^(?:module|exports)$/.test(name!) && !isLabel(this, key);
    return typeof value === "bigint" ? undefined : value;
  });
  return found;
};

/** Whether a statement only speaks of types, so that nothing is left of it when the file runs. */
const isType = (node: Node): boolean =>
  (node.importKind ?? node.exportKind) === "type" ||
  node.declare === true ||
  /^TS(?:Interface|TypeAlias|DeclareFunction)/.test(node.type) ||
  (!!node.declaration && isType(node.declaration));

/**
 * Whether a file runs without importing or exporting. It may be CommonJS that reaches its exports
 * without naming them (`this.a = 1`), so finding no change in it says nothing.
 */
const isScript = (path: string, body: ReadonlyArray<Node>): boolean => {
  if (/\.(?:m[jt]s|d\.c?ts)$/i.test(path)) return false;
  const rest = body.filter((node) => !isType(node));
  // A namespace may hold types alone, and is then gone as well.
  const marks = ({ type, declaration }: Node) =>
    /^(?:Import|Export)/.test(type) && declaration?.type !== "TSModuleDeclaration";
  return rest.length > 0 && !rest.some(marks);
};

interface Exports {
  /** Exported name to signature. */
  readonly signatures: ReadonlyMap<string, string>;
  readonly script: boolean;
}

/** `undefined` when the source cannot be read with certainty. */
const read = (path: string, source: string): Exports | undefined => {
  try {
    const { program, diagnostics } = parse(source, {
      lang: languageOf(path),
      sourceType: "module",
      preserveParens: false,
    });
    // The parser recovers from some errors and returns a tree all the same; that is a guess.
    if (diagnostics.some(({ severity }) => severity === "error")) return undefined;
    const body = program.body as unknown as ReadonlyArray<Node>;
    if (isCommonJs(path, body)) return undefined;

    const describeAll = (named: ReadonlyArray<Named>) =>
      Map.groupBy(
        named.map(([name, node]) => ({ name, ...describe(node) })),
        ({ name }) => name,
      );
    const locals = describeAll(body.flatMap(declared));
    let length = 0;
    const signatures = new Map<string, string>();
    for (const [name, all] of describeAll(body.flatMap(exported))) {
      const reached = new Set(all);
      for (const { text, uses } of reached) {
        length += text.length;
        if (length > MAX_SIGNATURES) return undefined;
        for (const used of uses) for (const local of locals.get(used) ?? []) reached.add(local);
      }
      signatures.set(name, [...reached].map(({ text }) => text).join("\n"));
    }
    return { signatures, script: isScript(path, body) };
  } catch {
    // The tree is deeper than the JavaScript stack.
    return undefined;
  }
};

/**
 * Computes deterministic public API changes, with `uninspected` when either version cannot be
 * read with certainty.
 */
export const diffPublicExportsDetailed = (
  path: string,
  baseContent: string | undefined,
  headContent: string | undefined,
): { readonly changes: ReadonlyArray<PublicExportChange>; readonly uninspected: boolean } => {
  const base = read(path, baseContent ?? "");
  const head = read(path, headContent ?? "");
  if (base === undefined || head === undefined) return { changes: [], uninspected: true };
  const [before, after] = [base.signatures, head.signatures];
  const changes = [...new Set([...before.keys(), ...after.keys()])]
    .filter((name) => before.get(name) !== after.get(name))
    .sort()
    .map((name): PublicExportChange => {
      const change = !before.has(name)
        ? "added"
        : after.has(name)
          ? "signature_changed"
          : "removed";
      return { path, name, change };
    });
  return { changes, uninspected: changes.length === 0 && (base.script || head.script) };
};
