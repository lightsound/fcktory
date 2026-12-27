import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vitest";
import { diffPublicExportsDetailed, isExportInspectablePath } from "../../src/gate/exports.ts";

const diffPublicExports = (path: string, base: string | undefined, head: string | undefined) =>
  diffPublicExportsDetailed(path, base, head).changes;

const UNINSPECTED = { changes: [], uninspected: true };

/** The names a module exports, in code-unit order. */
const exportedNames = (source: string): ReadonlyArray<string> =>
  diffPublicExports("src/names.ts", undefined, source).map(({ name }) => name);

describe("exported names", () => {
  it("extracts top-level TS/JS export declarations deterministically", () => {
    const source = `
      export const beta = 1;
      export let counter = 0;
      export var legacy = "x";
      export function alpha() { return 1; }
      export async function fetchItem() { return 2; }
      export class Service {}
      export abstract class BaseService {}
      export type UserId = string;
      export interface Config { readonly ok: boolean }
      export enum Mode { Fast, Safe }
      export const enum Flags { A = 1 }
      export namespace Utils { export const inner = 1; }
      export declare function nativeCall(): void;
      export declare const VERSION: string;
    `;
    expect(exportedNames(source)).toEqual([
      "BaseService",
      "Config",
      "Flags",
      "Mode",
      "Service",
      "UserId",
      "Utils",
      "VERSION",
      "alpha",
      "beta",
      "counter",
      "fetchItem",
      "legacy",
      "nativeCall",
    ]);
  });

  it("extracts default exports, named export lists, type exports, and star re-exports", () => {
    const source = `
      export default function main() {}
      export { localOne, localTwo as renamedTwo, type TypeOnly, type LocalT as RenamedT };
      export type { PureType, AliasT as ExportedT } from "./types.ts";
      export { keep } from "./other.ts";
      export * from "./all.ts";
      export * as ns from "./ns.ts";
      export type * from "./all-types.ts";
    `;
    expect(exportedNames(source)).toEqual([
      "* from ./all-types.ts",
      "* from ./all.ts",
      "ExportedT",
      "PureType",
      "RenamedT",
      "TypeOnly",
      "default",
      "keep",
      "localOne",
      "ns",
      "renamedTwo",
    ]);
  });

  it("extracts destructured and multi-variable export declarations", () => {
    const source = `
      export const { a, b: renamedB } = obj;
      export const [first, , third] = list;
      export const p = 1, q = { nested: true };
    `;
    expect(exportedNames(source)).toEqual(["a", "first", "p", "q", "renamedB", "third"]);
  });

  it("skips comments, strings, template literals, regexes, member access, and nested blocks", () => {
    const source = `
      // export const fromLineComment = 1;
      /*
        export function fromBlockComment() {}
      */
      const s1 = "export const fromDoubleQuote = 1;";
      const s2 = 'export const fromSingleQuote = 1;';
      const t1 = \`
        export const fromTemplate = 1;
        \${"export const fromTemplateExpr = 1;"}
        \${(() => { const x = { a: 1 }; return x.a; })()}
      \`;
      const r1 = /export const fromRegex = [{]/;
      const obj = { export: 1 };
      void obj.export;
      function wrapper() {
        const fake = "export const nested = 1";
        return fake;
      }
      export const realExport = 42;
    `;
    expect(exportedNames(source)).toEqual(["realExport"]);
  });

  it("deduplicates function overloads while preserving distinct merged kinds", () => {
    const source = `
      export function parse(input: string): number;
      export function parse(input: number): string;
      export function parse(input: string | number): string | number { return input; }
      export interface Token { readonly value: string }
      export const Token = { create: (value: string): Token => ({ value }) };
    `;
    expect(exportedNames(source)).toEqual(["Token", "parse"]);
  });
});

describe("diffPublicExports", () => {
  it("reports no changes when only implementation changes", () => {
    const base = `export function add(a: number, b: number) { return a - b; }\n`;
    const head = `export function add(a: number, b: number) { return a + b; }\n`;
    expect(diffPublicExports("src/math.ts", base, head)).toEqual([]);
  });

  it("detects added, removed, and changed public exports deterministically", () => {
    const base = `
      export const stable = 1;
      export const changed = () => 1;
      export function removedFn() {}
      export default function def() {}
    `;
    const head = `
      export const stable = 2;
      export function changed() { return 1; }
      export type AddedType = string;
      export default class Def {}
    `;
    expect(diffPublicExports("src/api.ts", base, head)).toEqual([
      { path: "src/api.ts", name: "AddedType", change: "added" },
      { path: "src/api.ts", name: "changed", change: "signature_changed" },
      { path: "src/api.ts", name: "default", change: "signature_changed" },
      { path: "src/api.ts", name: "removedFn", change: "removed" },
      // A public value is part of what users get (#33, 2026-12-25).
      { path: "src/api.ts", name: "stable", change: "signature_changed" },
    ]);
  });

  it("handles added and deleted files", () => {
    expect(diffPublicExports("src/new.ts", undefined, "export const x = 1;\n")).toEqual([
      { path: "src/new.ts", name: "x", change: "added" },
    ]);
    expect(diffPublicExports("src/old.ts", "export const x = 1;\n", undefined)).toEqual([
      { path: "src/old.ts", name: "x", change: "removed" },
    ]);
  });

  it("identifies JS/TS source extensions", () => {
    expect(isExportInspectablePath("src/a.ts")).toBe(true);
    expect(isExportInspectablePath("src/a.tsx")).toBe(true);
    expect(isExportInspectablePath("src/a.mts")).toBe(true);
    expect(isExportInspectablePath("src/a.cts")).toBe(true);
    expect(isExportInspectablePath("src/a.js")).toBe(true);
    expect(isExportInspectablePath("src/a.mjs")).toBe(true);
    expect(isExportInspectablePath("src/a.cjs")).toBe(true);
    expect(isExportInspectablePath("src/a.d.ts")).toBe(true);
    expect(isExportInspectablePath("README.md")).toBe(false);
    expect(isExportInspectablePath("package.json")).toBe(false);
  });
});

describe("audit regressions: regex, JSX, and generic initializers (#1, #2, #3, #7, #8, #9)", () => {
  it("handles regex after control-flow parens and division after !, ++, --, member keywords (#1, #3, #9)", () => {
    // #1: regex after if (...) must not spoof a removed export
    expect(
      diffPublicExports(
        "src/run.ts",
        `export const run = 1;\n`,
        `if (0) /;export const run = 1;/.test("");\n`,
      ),
    ).toEqual([{ path: "src/run.ts", name: "run", change: "removed" }]);

    // #9(1): regex with unbalanced brace after if (...) must not corrupt depth
    expect(
      exportedNames(
        `function check(s: string, on: boolean) { if (on) /[{]/.test(s); }\nexport function CriticalApi() {}\n`,
      ),
    ).toEqual(["CriticalApi"]);

    // #3 & #9(2): postfix !, ++, --, and obj.default before division / must not start a regex
    expect(
      exportedNames(`const half = () => { return size! / 2; };\nexport const run = 1;\n`),
    ).toEqual(["run"]);
    expect(
      exportedNames(
        `const half = (m: Map<string, number>) => m.get("a")! / 2; // don't divide by 0\nexport function CriticalApi() {}\n`,
      ),
    ).toEqual(["CriticalApi"]);
    expect(
      exportedNames(
        `const a = obj.default / 2; // don't\nconst b = i++ / 2; // don't\nconst c = j-- / 2; // don't\nexport const ok = 1;\n`,
      ),
    ).toEqual(["ok"]);

    // Prefix ! before regex and block } before regex must still treat /.../ as regex,
    // while object literal } before / must treat / as division
    expect(
      exportedNames(
        `if (!/;export const fake1 = 1;/.test(s)) {}\nif (ok) { f(); } /;export const fake2 = 1;/.test(s);\nconst v = ({ a: 1 } / 2); // don't\nexport const real = 1;\n`,
      ),
    ).toEqual(["real"]);
  });

  it("handles JSX tags, closing tags, apostrophes, nested expressions, and fragments in .tsx/.jsx (#2, #8)", () => {
    expect(
      diffPublicExports(
        "src/List.tsx",
        `export const L = () => xs.map((i) => <li>{i}</li>);\nexport const run = 1;\n`,
        `export const L = () => xs.map((i) => <li>{i}</li>);\n`,
      ),
    ).toEqual([{ path: "src/List.tsx", name: "run", change: "removed" }]);

    expect(
      diffPublicExports(
        "src/View.tsx",
        `export function View() { return (<div>{true && <span>ok</span>}</div>); }\nexport function CriticalApi() {}\n`,
        `export function View() { return (<div>{true && <span>ok</span>}</div>); }\n`,
      ),
    ).toEqual([{ path: "src/View.tsx", name: "CriticalApi", change: "removed" }]);

    expect(
      diffPublicExports(
        "src/Banner.tsx",
        `export function Banner() { return <p>Don't worry</p>; }\nexport function CriticalApi() {}\n`,
        `export function Banner() { return <p>Don't worry</p>; }\n`,
      ),
    ).toEqual([{ path: "src/Banner.tsx", name: "CriticalApi", change: "removed" }]);

    expect(
      diffPublicExports("src/Text.tsx", undefined, `const el = <p>export const run = 1;</p>;\n`),
    ).toEqual([]);

    expect(
      diffPublicExports(
        "src/Generic.tsx",
        undefined,
        `export const Generic = <T extends string>(x: T) => <><span>{x}</span></>;\nexport const after = 1;\n`,
      ),
    ).toEqual([
      { path: "src/Generic.tsx", name: "Generic", change: "added" },
      { path: "src/Generic.tsx", name: "after", change: "added" },
    ]);
  });

  it("handles generic type args, arrow return types, and expression keywords in variable exports (#7)", () => {
    expect(
      diffPublicExports(
        "src/session.ts",
        `export const Session = { id: "s" };\ntype Session = typeof Session;\nexport const cache = new Map<string, Session>();\n`,
        `const Session = { id: "s" };\ntype Session = typeof Session;\nexport const cache = new Map<string, Session>();\n`,
      ),
    ).toEqual([{ path: "src/session.ts", name: "Session", change: "removed" }]);

    expect(
      exportedNames(
        `export const a = async () => 1, b = 2;\nexport const c = [1] as const, d = 3;\nexport const e = function () { return 1; }, f = 4;\n`,
      ),
    ).toEqual(["a", "b", "c", "d", "e", "f"]);

    expect(
      exportedNames(
        `export const liveGateDeskLayer = (options: Opt): Layer.Layer<GateDesk, never, TreeStore | TreeDiff> => make();\n`,
      ),
    ).toEqual(["liveGateDeskLayer"]);
  });

  it("matches oxc-parser exported names across every TypeScript file in src/", () => {
    const srcRoot = join(import.meta.dirname, "../../src");
    const collect = (dir: string): Array<string> =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? collect(join(dir, entry.name))
          : entry.name.endsWith(".ts")
            ? [join(dir, entry.name)]
            : [],
      );

    interface AstNode {
      readonly type: string;
      readonly name?: string;
      readonly value?: string;
      readonly id?: AstNode | null;
      readonly declaration?: AstNode | null;
      readonly declarations?: ReadonlyArray<{ readonly id: AstNode }>;
      readonly specifiers?: ReadonlyArray<{ readonly exported: AstNode }>;
      readonly exported?: AstNode | null;
      readonly source?: { readonly value: string } | null;
      readonly properties?: ReadonlyArray<{
        readonly value?: AstNode;
        readonly argument?: AstNode;
      }>;
      readonly elements?: ReadonlyArray<AstNode | null>;
      readonly left?: AstNode;
      readonly argument?: AstNode;
    }

    const patternNames = (node: AstNode | null | undefined, out: Set<string>) => {
      if (!node) return;
      if (node.type === "Identifier" && node.name) out.add(node.name);
      else if (node.type === "AssignmentPattern") patternNames(node.left, out);
      else if (node.type === "RestElement") patternNames(node.argument, out);
      else if (node.type === "ObjectPattern") {
        for (const prop of node.properties ?? []) {
          patternNames(prop.value ?? prop.argument, out);
        }
      } else if (node.type === "ArrayPattern") {
        for (const elem of node.elements ?? []) patternNames(elem, out);
      }
    };

    const oxcNames = (file: string, source: string): ReadonlyArray<string> => {
      const parsed = parseSync(file, source);
      const names = new Set<string>();
      for (const stmt of parsed.program.body as unknown as ReadonlyArray<AstNode>) {
        if (stmt.type === "ExportDefaultDeclaration") {
          names.add("default");
        } else if (stmt.type === "ExportAllDeclaration") {
          if (stmt.exported) names.add(stmt.exported.name ?? stmt.exported.value ?? "");
          else if (stmt.source) names.add(`* from ${stmt.source.value}`);
        } else if (stmt.type === "ExportNamedDeclaration") {
          if (stmt.declaration) {
            const d = stmt.declaration;
            if (d.type === "VariableDeclaration") {
              for (const decl of d.declarations ?? []) patternNames(decl.id, names);
            } else if (d.id) {
              names.add(d.id.name ?? d.id.value ?? "");
            }
          }
          for (const spec of stmt.specifiers ?? []) {
            names.add(spec.exported.name ?? spec.exported.value ?? "");
          }
        }
      }
      return [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    };

    const mismatches: Array<string> = [];
    for (const file of collect(srcRoot)) {
      const rel = relative(srcRoot, file);
      const source = readFileSync(file, "utf8");
      const actual = exportedNames(source);
      const expected = oxcNames(rel, source);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        mismatches.push(
          `${rel}: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });
});

describe("Codex audit regressions: Unicode, signatures, re-export targets, fail-closed limits (B2, B3, B7)", () => {
  it("supports Unicode identifiers and U+2028/U+2029 line terminators (B2)", () => {
    const src =
      `// コメント\u2028export const 価格 = 100\u2029export function 計算(値: number) { return 値 * 2; }\n` +
      `export const f=async()=>0,g=1;\n`;
    expect(exportedNames(src)).toEqual(["f", "g", "価格", "計算"]);
    expect(
      diffPublicExports(
        "src/unicode.ts",
        src,
        `export const 価格 = 100;\nexport const f=async()=>0;\n`,
      ),
    ).toEqual([
      { path: "src/unicode.ts", name: "g", change: "removed" },
      { path: "src/unicode.ts", name: "計算", change: "removed" },
    ]);
  });

  it("detects signature changes in interfaces, types, default exports, functions, classes, and re-export targets (B3)", () => {
    // Interface property deleted
    expect(
      diffPublicExports(
        "src/user.ts",
        `export interface User { id: string; role: string; }\n`,
        `export interface User { id: string; }\n`,
      ),
    ).toEqual([{ path: "src/user.ts", name: "User", change: "signature_changed" }]);

    // Formatting/comment-only change inside interface does NOT trigger
    expect(
      diffPublicExports(
        "src/user.ts",
        `export interface User { id: string; /* keep */ role: string; }\n`,
        `export interface User {\n  id: string;\n  role: string;\n}\n`,
      ),
    ).toEqual([]);

    // Default export parameter type change
    expect(
      diffPublicExports(
        "src/def.ts",
        `export default function handler(x: number): number { return x + 1; }\n`,
        `export default function handler(x: string): number { return x.length; }\n`,
      ),
    ).toEqual([{ path: "src/def.ts", name: "default", change: "signature_changed" }]);

    // Default export body-only change does NOT trigger
    expect(
      diffPublicExports(
        "src/def.ts",
        `export default function handler(x: number): number { return x - 1; }\n`,
        `export default function handler(x: number): number { return x + 1; }\n`,
      ),
    ).toEqual([]);

    // Re-export source target change
    expect(
      diffPublicExports(
        "src/index.ts",
        `export { foo } from "./a.ts";\n`,
        `export { foo } from "./b.ts";\n`,
      ),
    ).toEqual([{ path: "src/index.ts", name: "foo", change: "signature_changed" }]);

    // Star-as re-export target change
    expect(
      diffPublicExports(
        "src/index.ts",
        `export * as ns from "./a.ts";\n`,
        `export * as ns from "./b.ts";\n`,
      ),
    ).toEqual([{ path: "src/index.ts", name: "ns", change: "signature_changed" }]);

    // Function param type change triggers, body-only does not
    expect(
      diffPublicExports(
        "src/fn.ts",
        `export function add(a: number, b: number): number { return a + b; }\n`,
        `export function add(a: bigint, b: bigint): bigint { return a + b; }\n`,
      ),
    ).toEqual([{ path: "src/fn.ts", name: "add", change: "signature_changed" }]);
  });

  it("matches oxc-parser on all B2/B3 regression snippets", () => {
    const snippets: ReadonlyArray<readonly [string, string]> = [
      ["b2-async-multi.ts", `export const f=async()=>0,g=1;\n`],
      ["b2-unicode.ts", `export const 価格 = 1;\nexport function 計算() {}\n`],
      ["b2-ls-ps.ts", `// note\u2028export const a = 1\u2029export const b = 2\n`],
      [
        "b2-regex.ts",
        `function c(ok: boolean) { if (ok) /[{]/.test("x"); }\nexport const kept = 1;\n`,
      ],
      [
        "b2-jsx.tsx",
        `export const View = () => <div><span>Don't</span></div>;\nexport const after = 1;\n`,
      ],
      [
        "b3-reexport.ts",
        `export { foo, bar as baz } from "./a.ts";\nexport default function (x: number) { return x; }\n`,
      ],
    ];
    for (const [file, code] of snippets) {
      const parsed = parseSync(file, code);
      expect(parsed.errors).toEqual([]);
      const actual = diffPublicExports(file, undefined, code)
        .map((c) => c.name)
        .sort();
      const expected: Array<string> = [];
      for (const stmt of parsed.program.body as unknown as ReadonlyArray<Record<string, unknown>>) {
        if (stmt.type === "ExportDefaultDeclaration") expected.push("default");
        if (stmt.type === "ExportNamedDeclaration") {
          const decl = stmt.declaration as Record<string, unknown> | null;
          if (decl?.type === "VariableDeclaration") {
            for (const d of decl.declarations as ReadonlyArray<{ id: { name: string } }>) {
              expected.push(d.id.name);
            }
          } else if (decl && typeof (decl.id as { name?: string } | undefined)?.name === "string") {
            expected.push((decl.id as { name: string }).name);
          }
          for (const spec of (stmt.specifiers ?? []) as ReadonlyArray<{
            exported: { name: string };
          }>) {
            expected.push(spec.exported.name);
          }
        }
      }
      expect(actual).toEqual(expected.sort());
    }
  });

  it("fails closed without throwing RangeError on 10k-deep destructuring or 130k exports (B7)", () => {
    const deep = `export const ${"{ a: ".repeat(10_000)}x${" }".repeat(10_000)} = obj;\n`;
    expect(() => exportedNames(deep)).not.toThrow();

    const manyNames = `export var ${Array.from({ length: 130_000 }, (_, i) => `v${i}`).join(",")};\n`;
    expect(() => exportedNames(manyNames)).not.toThrow();
  });
});

describe("Round 2 review regressions (#13-#20, #22-#24)", () => {
  it("handles Unicode identifier division (#13, #22) and of / for await / case block / as type division (#17, #20)", () => {
    expect(
      exportedNames(`const f = () => { return 値 / 2 } // a/b\nexport const run = 1;\n`),
    ).toEqual(["run"]);
    expect(
      exportedNames(
        `const f = (café: number) => { return café / 2; }; // ok\nexport function CriticalApi() {}\n`,
      ),
    ).toEqual(["CriticalApi"]);
    expect(
      exportedNames(
        `function f(yield_, of) { return of / 2 } // per/unit\nexport const run = 1;\n`,
      ),
    ).toEqual(["run"]);
    expect(
      exportedNames(`for await (const x of y) /[{]/.test(x);\nexport const run = 1;\n`),
    ).toEqual(["run"]);
    expect(
      exportedNames(
        `function f(k: number, s: string) { switch (k) { case 1: { g(); } /[{]/.test(s); } }\nexport function CriticalApi() {}\n`,
      ),
    ).toEqual(["CriticalApi"]);
    expect(
      exportedNames(
        `const half = (a: unknown) => { return a as Brand<number> / 2; }; // divide\nconst half2 = (a: unknown) => { return a as {} / 2; }; // divide\nexport function CriticalApi() {}\n`,
      ),
    ).toEqual(["CriticalApi"]);
  });

  it("handles .tsx generic function types, <const T,>, JSX tag comments, generic JSX tags, and .js JSX (#14, #16, #19)", () => {
    expect(
      diffPublicExports(
        "src/V.tsx",
        `type Fn = <T>(x: T) => T;\ninterface P { render: <T>(x: T) => T }\nfunction f(cb: <T>(x: T) => void) {}\nexport const g = <const T,>(x: T) => x;\nexport const run = 1;\n`,
        `type Fn = <T>(x: T) => T;\ninterface P { render: <T>(x: T) => T }\nfunction f(cb: <T>(x: T) => void) {}\nexport const g = <const T,>(x: T) => x;\n`,
      ),
    ).toEqual([{ path: "src/V.tsx", name: "run", change: "removed" }]);

    expect(
      diffPublicExports(
        "src/Btn.tsx",
        `export const View = () => (<button id="b"\n // don't submit twice\n /* a -> b */\n type="button">ok</button>);\nexport function CriticalApi() {}\n`,
        `export const View = () => (<button id="b"\n // don't submit twice\n /* a -> b */\n type="button">ok</button>);\n`,
      ),
    ).toEqual([{ path: "src/Btn.tsx", name: "CriticalApi", change: "removed" }]);

    expect(
      diffPublicExports(
        "src/Sel.tsx",
        `export const V = () => <div><Select<string> items={xs} /></div>;\nexport function CriticalApi() {}\n`,
        `export const V = () => <div><Select<string> items={xs} /></div>;\n`,
      ),
    ).toEqual([{ path: "src/Sel.tsx", name: "CriticalApi", change: "removed" }]);

    expect(
      diffPublicExports(
        "src/Fake.tsx",
        undefined,
        `const el = <Select<string> value="a">\nexport const fake = 1;\n</Select>;\nconst el2 = <div /* c */>\nexport const fake2 = 1;\n</div>;\n`,
      ),
    ).toEqual([]);

    expect(
      diffPublicExports(
        "src/App.js",
        `export function B() { return <p>Don't worry</p>; }\nexport function Api() {}\n`,
        `export function B() { return <p>Don't worry</p>; }\n`,
      ),
    ).toEqual([{ path: "src/App.js", name: "Api", change: "removed" }]);
  });

  it("handles generic union/array followers, < / <= comparisons, ASI edges, computed destructuring, export import, and decorators (#15, #18, #23, #24)", () => {
    // #15
    expect(
      diffPublicExports(
        "src/cache.ts",
        `export const Session = 1;\nexport const cache = store as Map<string, Session> | undefined;\n`,
        `const Session = 1;\nexport const cache = store as Map<string, Session> | undefined;\n`,
      ),
    ).toEqual([{ path: "src/cache.ts", name: "Session", change: "removed" }]);
    expect(exportedNames(`export const a = x as Array<Rec<K, V>>[], b = 2;\n`)).toEqual(["a", "b"]);

    // #18
    expect(
      exportedNames(
        `export const isSmall = x < 10, CriticalApi = y > 0;\nexport const ok = a <= b, CriticalApi2 = c >= d;\n`,
      ),
    ).toEqual(["CriticalApi", "CriticalApi2", "isSmall", "ok"]);

    // #23
    expect(
      diffPublicExports(
        "src/asi.ts",
        `export const primary = map.get("a")!\nexport const Session = 2\n`,
        `export const primary = map.get("a")!\nconst local = 1, Session = 2\n`,
      ),
    ).toEqual([{ path: "src/asi.ts", name: "Session", change: "removed" }]);
    expect(
      exportedNames(
        `export const active = state\n !== "idle",\n CriticalApi = 1;\nexport const isStr = (x: unknown): x is\n string => typeof x === "string",\n CriticalApi2 = 1;\n`,
      ),
    ).toEqual(["CriticalApi", "CriticalApi2", "active", "isStr"]);

    // #24
    expect(
      exportedNames(
        `export const { [KEY]: { CriticalApi } } = obj;\nexport import CriticalApi2 = Ns.Api;\nexport @sealed class CriticalApi3 {}\n`,
      ),
    ).toEqual(["CriticalApi", "CriticalApi2", "CriticalApi3"]);
  });

  it("detects local alias target swaps and object/complex function return type changes (Codex R2 B3)", () => {
    // Pattern 1: export { a as b } -> export { c as b }
    expect(
      diffPublicExports(
        "src/alias.ts",
        `const a = 1; const c = 2;\nexport { a as b };\n`,
        `const a = 1; const c = 2;\nexport { c as b };\n`,
      ),
    ).toEqual([{ path: "src/alias.ts", name: "b", change: "signature_changed" }]);

    // Pattern 2: function object-literal return type change ({ id: number } -> {})
    expect(
      diffPublicExports(
        "src/ret.ts",
        `export function getUser(): { id: number } { return { id: 1 }; }\n`,
        `export function getUser(): {} { return {}; }\n`,
      ),
    ).toEqual([{ path: "src/ret.ts", name: "getUser", change: "signature_changed" }]);

    // Body-only change with object return type must NOT trigger
    expect(
      diffPublicExports(
        "src/ret.ts",
        `export function getUser(): { id: number } { return { id: 1 }; }\n`,
        `export function getUser(): { id: number } { return { id: 2 }; }\n`,
      ),
    ).toEqual([]);

    // Nested/union return type, default function, function expression, class method return type
    expect(
      diffPublicExports(
        "src/complex-ret.ts",
        [
          `export function unionRet(): { a: { b: number } } | { c: string } { return { c: "" }; }`,
          `export default function (): { id: number } { return { id: 1 }; }`,
          `export const exprFn = function (): { id: number } { return { id: 1 }; };`,
          `export class Svc { get(): { id: number } { return { id: 1 }; } }`,
        ].join("\n"),
        [
          `export function unionRet(): { a: { b: string } } | { c: string } { return { c: "" }; }`,
          `export default function (): {} { return {}; }`,
          `export const exprFn = function (): {} { return {}; };`,
          `export class Svc { get(): {} { return {}; } }`,
        ].join("\n"),
      ),
    ).toEqual([
      { path: "src/complex-ret.ts", name: "Svc", change: "signature_changed" },
      { path: "src/complex-ret.ts", name: "default", change: "signature_changed" },
      { path: "src/complex-ret.ts", name: "exprFn", change: "signature_changed" },
      { path: "src/complex-ret.ts", name: "unionRet", change: "signature_changed" },
    ]);
  });

  it("detects signature changes past generic constraints with { } on functions, interfaces, and classes (#1)", () => {
    expect(
      diffPublicExportsDetailed(
        "src/a.ts",
        `export function f<T extends { id: string }>(x: T, y: number): void {}`,
        `export function f<T extends { id: string }>(x: T, y: string, z: boolean): number { return 1 }`,
      ),
    ).toEqual({
      changes: [{ path: "src/a.ts", name: "f", change: "signature_changed" }],
      uninspected: false,
    });

    expect(
      diffPublicExportsDetailed(
        "src/a.ts",
        `export interface State<T = {}> { value: T; reset(): void }`,
        `export interface State<T = {}> { value: T }`,
      ),
    ).toEqual({
      changes: [{ path: "src/a.ts", name: "State", change: "signature_changed" }],
      uninspected: false,
    });

    expect(
      diffPublicExportsDetailed(
        "src/a.ts",
        `export class Repo<T extends { id: string }> { get(): T { return {} as T; } del(): void {} }`,
        `export class Repo<T extends { id: string }> { get(): T { return {} as T; } }`,
      ),
    ).toEqual({
      changes: [{ path: "src/a.ts", name: "Repo", change: "signature_changed" }],
      uninspected: false,
    });
  });

  it("tracks local declaration signatures for export { name } and export default ident (#2, #13)", () => {
    expect(
      diffPublicExportsDetailed(
        "src/v.ts",
        `function verify(token: string): boolean { return true; }\nexport { verify };\n`,
        `function verify(token: string, skip: boolean, more: number): Promise<void> { return Promise.resolve(); }\nexport { verify };\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/v.ts", name: "verify", change: "signature_changed" }],
      uninspected: false,
    });

    // Body-only change in local re-exported function does NOT trigger
    expect(
      diffPublicExportsDetailed(
        "src/v.ts",
        `function verify(token: string): boolean { return true; }\nexport { verify };\n`,
        `function verify(token: string): boolean { return token.length > 0; }\nexport { verify };\n`,
      ),
    ).toEqual({ changes: [], uninspected: false });

    expect(
      diffPublicExportsDetailed(
        "src/c.ts",
        `class A { run(a: string) {} }\nexport default A;\n`,
        `class A {}\nexport default A;\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/c.ts", name: "default", change: "signature_changed" }],
      uninspected: false,
    });

    expect(
      diffPublicExportsDetailed(
        "src/u.ts",
        `interface User { id: string; role: string }\nfunction verify(token: string): User { return { id: token, role: "admin" }; }\nexport { verify, type User };\nexport default verify;\n`,
        `interface User { id: number }\nconst verify = 123;\nexport { verify, type User };\nexport default verify;\n`,
      ),
    ).toEqual({
      changes: [
        { path: "src/u.ts", name: "User", change: "signature_changed" },
        { path: "src/u.ts", name: "default", change: "signature_changed" },
        { path: "src/u.ts", name: "verify", change: "signature_changed" },
      ],
      uninspected: false,
    });
  });

  it("detects CommonJS exports/module.exports, TS export =, and declare module changes (#4)", () => {
    expect(
      diffPublicExportsDetailed(
        "src/a.js",
        `exports.verifyToken = function (t) {};\nmodule.exports.other = 1;\n`,
        `module.exports.other = 1;\n`,
      ),
    ).toEqual(UNINSPECTED);

    expect(
      diffPublicExportsDetailed("src/eq.ts", `export = a;\n`, `export = b;\n`).changes,
    ).toEqual([{ path: "src/eq.ts", name: "export=", change: "signature_changed" }]);

    expect(
      diffPublicExportsDetailed(
        "src/amb.d.ts",
        `declare module "x" { export function run(a: string): void; }\n`,
        `declare module "x" {}\n`,
      ).changes,
    ).toEqual([{ path: "src/amb.d.ts", name: "module:x", change: "signature_changed" }]);
  });

  it("captures curried arrow chains, exported object literal methods, newline function { , and destructuring generic defaults (#5, #8, #10)", () => {
    // #5: curried arrows & exported object literal methods
    expect(
      diffPublicExportsDetailed(
        "src/curry.ts",
        `export const f = (a: string) => (b: number): string => "";\n`,
        `export const f = (a: string) => (b: boolean, c: Date): number => 1;\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/curry.ts", name: "f", change: "signature_changed" }],
      uninspected: false,
    });

    expect(
      diffPublicExportsDetailed(
        "src/obj.ts",
        `export const api = { get(id: string) { return id; }, del(id: string) {} };\n`,
        `export const api = { get(id: string) { return id; } };\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/obj.ts", name: "api", change: "signature_changed" }],
      uninspected: false,
    });

    // Body-only change inside exported object literal method must NOT trigger
    expect(
      diffPublicExportsDetailed(
        "src/obj.ts",
        `export const api = { get(id: string) { return id; } };\n`,
        `export const api = { get(id: string) { return id.trim(); } };\n`,
      ),
    ).toEqual({ changes: [], uninspected: false });

    // #8: newline before { in function expression
    expect(
      diffPublicExportsDetailed(
        "src/a.js",
        `export const a = function ()\n{\n return 1;\n}, CriticalApi = 2;\n`,
        `export const a = function ()\n{\n return 1;\n};\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/a.js", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    // #10: destructuring default with generic type arguments
    expect(exportedNames(`export const { a = new Map<string, number>() } = opts;\n`)).toEqual([
      "a",
    ]);
  });

  it("handles bitshifts, comparisons, async generic defaults, literal values, JSX fn-type args, ternary templates, and TS decorators/types (#11, #12, #14, #15, #16)", () => {
    // #11
    expect(
      diffPublicExportsDetailed(
        "src/x.ts",
        `export const MASK = 1 << 10, CriticalApi = 2 >> (1);\n`,
        `export const MASK = 1 << 10;\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/x.ts", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    expect(
      diffPublicExportsDetailed(
        "src/x.ts",
        `export const isSmall = fn() < 10, CriticalApi = y > (0);\n`,
        `export const isSmall = fn() < 10;\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/x.ts", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    expect(
      diffPublicExportsDetailed(
        "src/x.ts",
        `export const fn = async <T = Record<string, number>>(x: T) => x, CriticalApi = 1;\n`,
        `export const fn = async <T = Record<string, number>>(x: T) => x;\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/x.ts", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    // #12: enum numbers, numeric literal types, template literal types, escaped string literals
    expect(
      diffPublicExportsDetailed(
        "src/a.ts",
        [
          `export enum ExitCode { Pass = 0, Fail = 1 }`,
          `export interface EventEnvelope { readonly v: 1 }`,
          "export type PinRef = `refs/fcktory/pins/${string}`;",
          `export type Delim = "\\n";`,
        ].join("\n"),
        [
          `export enum ExitCode { Pass = 10, Fail = 99 }`,
          `export interface EventEnvelope { readonly v: 2 }`,
          "export type PinRef = `refs/heads/${string}`;",
          `export type Delim = "n";`,
        ].join("\n"),
      ),
    ).toEqual({
      changes: [
        { path: "src/a.ts", name: "Delim", change: "signature_changed" },
        { path: "src/a.ts", name: "EventEnvelope", change: "signature_changed" },
        { path: "src/a.ts", name: "ExitCode", change: "signature_changed" },
        { path: "src/a.ts", name: "PinRef", change: "signature_changed" },
      ],
      uninspected: false,
    });

    // #14: JSX self-closing generic with => and generic fn type with /* ) */ comment
    expect(
      diffPublicExportsDetailed(
        "src/v.tsx",
        `export const V = () => <div><Select<(x: string) => void> /></div>;\nexport function CriticalApi() {}\n// </div>\n`,
        `export const V = () => <div><Select<(x: string) => void> /></div>;\n// </div>\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/v.tsx", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    expect(
      diffPublicExportsDetailed(
        "src/f.tsx",
        `type Fn = <T>(/* ) */ x: T) => T;\nexport function CriticalApi() {}\n// </T>\n`,
        `type Fn = <T>(/* ) */ x: T) => T;\n// </T>\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/f.tsx", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    // #15: ternary with template interpolation before : { b: 1 } / 2
    expect(
      diffPublicExportsDetailed(
        "src/t.js",
        "const v = flag ? `${a}` : { b: 1 } / 2; // /*\nexport function CriticalApi() {}\n// */\n",
        "const v = flag ? `${a}` : { b: 1 } / 2; // /*\n// */\n",
      ),
    ).toEqual({
      changes: [{ path: "src/t.js", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    // #16: generic decorator, fn-returning arrow return type, readonly newline, class method default type param
    expect(
      diffPublicExportsDetailed(
        "src/m.ts",
        [
          `export @ns.dec<string>(1) class CriticalService {}`,
          `export const makeAdder = (a: number): (b: number) => number => (b) => a + b;`,
          `export type List = readonly\n string[]`,
          `export class Svc { run<T = string>(a: T, b: number): boolean { return true; } }`,
        ].join("\n"),
        [
          `export const makeAdder = (a: number): (b: number) => string => (b) => String(a + b);`,
          `export type List = readonly\n number[]`,
          `export class Svc { run<T = string>(a: number): void {} }`,
        ].join("\n"),
      ),
    ).toEqual({
      changes: [
        { path: "src/m.ts", name: "CriticalService", change: "removed" },
        { path: "src/m.ts", name: "List", change: "signature_changed" },
        { path: "src/m.ts", name: "Svc", change: "signature_changed" },
        { path: "src/m.ts", name: "makeAdder", change: "signature_changed" },
      ],
      uninspected: false,
    });
  });

  it("handles review round 4 regressions (#19-#23, #27-#34)", () => {
    // #19 & #28: generic function type as first type arg (<<T>...>) must not break angle tracking
    expect(
      diffPublicExportsDetailed(
        "src/a.ts",
        `export const m: Map<<T>(x: T) => T, number> = new Map(), CriticalApi = 1;\n`,
        `export const m: Map<<T>(x: T) => T, number> = new Map();\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/a.ts", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    expect(
      diffPublicExportsDetailed(
        "src/pool.ts",
        `export const wrap = make<<T, U>(x: T, y: U) => T>(), CriticalApi = 1;\n`,
        `export const wrap = make<<T, U>(x: T, y: U) => T>();\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/pool.ts", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    expect(
      diffPublicExportsDetailed(
        "src/pool.ts",
        `export function getRunner(): Promise<<T = { id: string }>(x: T) => number> { return null as any; }\n`,
        `export function getRunner(): Promise<<T = { id: string }>(x: T, y: boolean) => void> { return null as any; }\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/pool.ts", name: "getRunner", change: "signature_changed" }],
      uninspected: false,
    });

    // #20: conditional/ternary arrow initializer
    expect(
      diffPublicExportsDetailed(
        "src/a.ts",
        `export const f = c ? (a: string) => 1 : (b: number) => 2;\n`,
        `export const f = c ? (a: number, z: Date) => 1 : (b: number) => 2;\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/a.ts", name: "f", change: "signature_changed" }],
      uninspected: false,
    });

    // #21 & #31: CommonJS is not read, however it is written
    expect(
      diffPublicExportsDetailed(
        "src/a.js",
        `exports["verify"] = function (t) {};\n`,
        `const noop = 1;\n`,
      ),
    ).toEqual(UNINSPECTED);

    for (const cjsBase of [
      `Object.defineProperty(exports, "verify", { enumerable: true, get: function () { return x; } });\n`,
      `if (ok) { module.exports = { verify, other }; }\n`,
      `Object.assign(module.exports, { verify, other });\n`,
      `if (a) exports.verify = 1\n`,
      `(function (exports) { exports.verify = 1; })(exports);\n`,
    ]) {
      const res = diffPublicExportsDetailed("src/dyn.js", cjsBase, `const noop = 1;\n`);
      expect(res).toEqual(UNINSPECTED);
    }

    // #22: semicolon-less local declaration after >, /regex/, x.readonly, x.of
    for (const prefix of [
      `type A = B<C>`,
      `let p: Promise<void>`,
      `const s = /a/g`,
      `const s = x.readonly`,
      `const s = x.of`,
    ]) {
      expect(
        diffPublicExportsDetailed(
          "src/a.ts",
          `${prefix}\nfunction verify(a: string) {}\nexport { verify }\n`,
          `${prefix}\nfunction verify(a: number) {}\nexport { verify }\n`,
        ),
      ).toEqual({
        changes: [{ path: "src/a.ts", name: "verify", change: "signature_changed" }],
        uninspected: false,
      });
    }

    // #23 & #31: shorthand object properties resolve localDecls
    expect(
      diffPublicExportsDetailed(
        "src/auth.js",
        `function verifyToken(token, strict) { return Boolean(token && strict); }\nmodule.exports = { verifyToken };\n`,
        `function verifyToken() { return true; }\nmodule.exports = { verifyToken };\n`,
      ),
    ).toEqual(UNINSPECTED);

    expect(
      diffPublicExportsDetailed(
        "src/auth.ts",
        `function verifyToken(token: string, strict: boolean): boolean { return strict; }\nexport const Auth = { verifyToken };\nexport default { verifyToken };\n`,
        `function verifyToken(token: number): Promise<void> { return Promise.resolve(); }\nexport const Auth = { verifyToken };\nexport default { verifyToken };\n`,
      ),
    ).toEqual({
      changes: [
        { path: "src/auth.ts", name: "Auth", change: "signature_changed" },
        { path: "src/auth.ts", name: "default", change: "signature_changed" },
      ],
      uninspected: false,
    });

    // #27: bodyless declare module "*.svg"; must not skip subsequent exports
    expect(
      diffPublicExportsDetailed(
        "src/a.ts",
        `function verify(token: string): boolean { return true; }\ndeclare module "*.svg";\nexport { verify };\n`,
        `function verify(token: string, bypassAuth: boolean): Promise<null> { return Promise.resolve(null); }\ndeclare module "*.svg";\nexport { verify };\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/a.ts", name: "verify", change: "signature_changed" }],
      uninspected: false,
    });

    expect(
      exportedNames(`declare module "*.svg";\nexport function CriticalApi(): void {}\n`),
    ).toEqual(["CriticalApi", "module:*.svg"]);

    // #29: <const T = string>(x?: T) => x and <Select <(x: string) => void> /> in .tsx
    expect(
      diffPublicExportsDetailed(
        "src/const-param.tsx",
        `export const id = <const T = string>(x?: T) => x;\nexport function CriticalApi() {}\n// </const>\n`,
        `export const id = <const T = string>(x?: T) => x;\n// </const>\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/const-param.tsx", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    expect(
      diffPublicExportsDetailed(
        "src/space-jsx.tsx",
        `export const V = () => <div><Select <(x: string) => void> /></div>;\nexport function CriticalApi() {}\n// </div>\n`,
        `export const V = () => <div><Select <(x: string) => void> /></div>;\n// </div>\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/space-jsx.tsx", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    // #30: ternary true-branch arrow return type colon before : { a: 1 } / 2
    expect(
      diffPublicExportsDetailed(
        "src/tern.ts",
        `const w = flag ? (x): number => x : { a: 1 } / (2 as any); // /*\nexport function CriticalApi() {}\n// */\n`,
        `const w = flag ? (x): number => x : { a: 1 } / (2 as any); // /*\n// */\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/tern.ts", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    // #32: class arrow field signatures and import x = require(...)
    expect(
      diffPublicExportsDetailed(
        "src/svc.ts",
        `export class AuthService {\n readonly verify = (token: string): boolean => true;\n}\n`,
        `export class AuthService {\n readonly verify = (token: number, skip: boolean): void => {};\n}\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/svc.ts", name: "AuthService", change: "signature_changed" }],
      uninspected: false,
    });

    expect(
      diffPublicExportsDetailed(
        "src/cjs-bridge.ts",
        `import auth = require("./real-auth");\nexport { auth };\nexport = auth;\n`,
        `import auth = require("./mock-auth");\nexport { auth };\nexport = auth;\n`,
      ),
    ).toEqual({
      changes: [
        { path: "src/cjs-bridge.ts", name: "auth", change: "signature_changed" },
        { path: "src/cjs-bridge.ts", name: "export=", change: "signature_changed" },
      ],
      uninspected: false,
    });

    // #33: function expression return type () => T / (A | B) before newline {, and multiline tagged template
    expect(
      diffPublicExportsDetailed(
        "src/fn.ts",
        `export const a = function (): () => number\n{\n return () => 1;\n}, CriticalApi = 2;\nexport const b = function (): (string | number)\n{\n return 1;\n}, CriticalApi2 = 3;\n`,
        `export const a = function (): () => number\n{\n return () => 1;\n};\nexport const b = function (): (string | number)\n{\n return 1;\n};\n`,
      ),
    ).toEqual({
      changes: [
        { path: "src/fn.ts", name: "CriticalApi", change: "removed" },
        { path: "src/fn.ts", name: "CriticalApi2", change: "removed" },
      ],
      uninspected: false,
    });

    expect(
      diffPublicExportsDetailed(
        "src/sql.ts",
        "export const query = gql\n `query { user { id } }`, CriticalApi = 1;\n",
        "export const query = gql\n `query { user { id } }`;\n",
      ),
    ).toEqual({
      changes: [{ path: "src/sql.ts", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    // #34: regex literal value preserved in public export signatures
    expect(
      diffPublicExportsDetailed(
        "src/re.ts",
        `export default /^admin-[0-9]+$/i;\n`,
        `export default /.*/;\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/re.ts", name: "default", change: "signature_changed" }],
      uninspected: false,
    });
  });

  it("handles review round 5 regressions (#35-#37, #39-#45)", () => {
    // #35 & #40: general CommonJS fail-closed (any unhandled exports / module["exports"] / conditional if\n)
    for (const cjsBase of [
      `__exportStar(require("./x"), exports);\n`,
      `__export(exports, { verify: () => verify });\n`,
      `Object.defineProperties(exports, { verify: { value: 1 } });\n`,
      `Reflect.defineProperty(exports, "verify", { value: 1 });\n`,
      `module["exports"] = { verify };\n`,
      `exports.verify ||= fn;\n`,
      `const e = exports; e.verify = 1;\n`,
      `({ verify: exports.verify } = api);\n`,
      `(function (e) { e.verify = 1; })(exports);\n`,
      `if (ok) { module["exports"] = { verify }; }\n`,
    ]) {
      const res = diffPublicExportsDetailed("src/a.js", cjsBase, `const noop = 1;\n`);
      expect(res).toEqual(UNINSPECTED);
    }
    expect(
      diffPublicExportsDetailed(
        "src/a.js",
        `if (ok)\n  exports.verify = 1;\n`,
        `if (false)\n  exports.verify = 1;\n`,
      ).uninspected,
    ).toBe(true);

    // #36 & #43: transitive local binding resolution, require(...) tracking, and wrapper calls
    expect(
      diffPublicExportsDetailed(
        "src/a.js",
        `function verify(a, b) {}\nconst api = { verify };\nmodule.exports = api;\n`,
        `function verify() {}\nconst api = { verify };\nmodule.exports = api;\n`,
      ),
    ).toEqual(UNINSPECTED);

    expect(
      diffPublicExportsDetailed(
        "src/a.ts",
        `function verify(a: string, b: number) {}\nconst api = { verify };\nexport { api };\nexport default api;\nexport const v2 = verify;\nexport const frozen = Object.freeze({ verify });\n`,
        `function verify() {}\nconst api = { verify };\nexport { api };\nexport default api;\nexport const v2 = verify;\nexport const frozen = Object.freeze({ verify });\n`,
      ),
    ).toEqual({
      changes: [
        { path: "src/a.ts", name: "api", change: "signature_changed" },
        { path: "src/a.ts", name: "default", change: "signature_changed" },
        { path: "src/a.ts", name: "frozen", change: "signature_changed" },
        { path: "src/a.ts", name: "v2", change: "signature_changed" },
      ],
      uninspected: false,
    });

    expect(
      diffPublicExportsDetailed(
        "src/req.js",
        `const { verify } = require("./real");\nmodule.exports = { verify };\n`,
        `const { verify } = require("./mock");\nmodule.exports = { verify };\n`,
      ),
    ).toEqual(UNINSPECTED);

    expect(
      diffPublicExportsDetailed(
        "src/req2.js",
        `const verify = require("./real");\nmodule.exports = verify;\n`,
        `const verify = require("./mock");\nmodule.exports = verify;\n`,
      ),
    ).toEqual(UNINSPECTED);

    // #37 & #45: forward function/class expression skipping across newline { and complex return types
    for (const expr of [
      `function (): { a: () => void }\n{\n return x\n}`,
      `function (): { id: number }\n{\n return { id: 1 };\n}`,
      `function (): Record<string, number>["a"]\n{\n return 1;\n}`,
      `function (): typeof b[number]\n{\n return 1;\n}`,
      `function (): [() => void, number]\n{\n return [() => {}, 1];\n}`,
      `function (): A | (() => void)\n{\n return 1;\n}`,
      `function (): new () => X\n{\n return X;\n}`,
      `function (): (a: number) => (b: string) => void\n{\n return () => () => {};\n}`,
      `function (x: unknown): asserts this is Bar\n{\n}`,
      `async function* name(a = (1))\n{\n yield a;\n}`,
      `function ()\n: number\n{\n return 1;\n}`,
      `class\n{\n m() {}\n}`,
      `class extends B<C>\n{\n m() {}\n}`,
    ]) {
      expect(
        diffPublicExportsDetailed(
          "src/fn.ts",
          `export const a = ${expr}, CriticalApi = 1;\n`,
          `export const a = ${expr};\n`,
        ),
      ).toEqual({
        changes: [{ path: "src/fn.ts", name: "CriticalApi", change: "removed" }],
        uninspected: false,
      });
    }

    // #39: identifier bitshift `flags << 2` followed by `> (...)` comparison must not swallow CriticalApi
    expect(
      diffPublicExportsDetailed(
        "src/a.ts",
        `export const MASK = flags << 2, CriticalApi = a > (0) ? b > (1) : 0;\n`,
        `export const MASK = flags << 2;\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/a.ts", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    // #41: <Fn>\n function () {} and count >\n type must NOT break ASI; x?.readonly and const s = of MUST break ASI
    expect(
      diffPublicExportsDetailed(
        "src/a.ts",
        `export const fn = <Fn>\n  function () { return 1; }, CriticalApi = 2;\n`,
        `export const fn = <Fn>\n  function () { return 1; };\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/a.ts", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    expect(
      diffPublicExportsDetailed(
        "src/a.ts",
        `const type = 0;\nexport const ok = count >\n  type, CriticalApi = 2;\n`,
        `const type = 0;\nexport const ok = count >\n  type;\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/a.ts", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    for (const prefix of [`const s = x?.readonly`, `const s = of`]) {
      expect(
        diffPublicExportsDetailed(
          "src/a.ts",
          `${prefix}\nfunction verify(a: string) {}\nexport { verify }\n`,
          `${prefix}\nfunction verify(a: number) {}\nexport { verify }\n`,
        ),
      ).toEqual({
        changes: [{ path: "src/a.ts", name: "verify", change: "signature_changed" }],
        uninspected: false,
      });
    }

    // #42: flag ? foo() : (x: number) => x must NOT leak ternaryDepth; Result<(y: string) => void, Error> must work
    expect(
      diffPublicExportsDetailed(
        "src/s.ts",
        `const g = flag ? foo() : (x: number) => x\nlabel: { run(); } /a\\/*b/.test(s);\nexport function CriticalApi() {}\n// */\n`,
        `const g = flag ? foo() : (x: number) => x\nlabel: { run(); } /a\\/*b/.test(s);\n// */\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/s.ts", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    expect(
      diffPublicExportsDetailed(
        "src/tern.ts",
        `const w = flag ? (x): Result<(y: string) => void, Error> => r : { a: 1 } / (2 as any); // /*\nexport function CriticalApi() {}\n// */\n`,
        `const w = flag ? (x): Result<(y: string) => void, Error> => r : { a: 1 } / (2 as any); // /*\n// */\n`,
      ),
    ).toEqual({
      changes: [{ path: "src/tern.ts", name: "CriticalApi", change: "removed" }],
      uninspected: false,
    });

    // #44: without the semicolon, `[` goes on with the string: a syntax error in TypeScript too
    const field = `export class AuthService {\n  readonly tag = "auth"`;
    const method = `\n  [Symbol.iterator](): Iterator<string> { return null as any; }\n}\n`;
    expect(diffPublicExportsDetailed("src/svc.ts", `${field}${method}`, `${field}\n}\n`)).toEqual(
      UNINSPECTED,
    );
    expect(diffPublicExports("src/svc.ts", `${field};${method}`, `${field}\n}\n`)).toEqual([
      { path: "src/svc.ts", name: "AuthService", change: "signature_changed" },
    ]);
  });
});

describe("what an export leads to (#33)", () => {
  /** Where users meet a type `T` of the module. */
  const PLACES: Readonly<Record<string, string>> = {
    "a function's result": `export function api(): T { return load(); }`,
    "a function's parameter": `export function api(x: T): void {}`,
    "an arrow's result": `export const api = (): T => load();`,
    "the inner arrow of a curried one": `export const api = (a: string) => (b: T): void => {};`,
    "a const's type": `export const api: T = load();`,
    "a cast": `export const api = load() as T;`,
    "a call's type argument": `export const api = make<T>();`,
    "a generator handed to a call": `export const api = wrap(function* (x: T) {});`,
    "an interface's member": `export interface api { readonly x: T }`,
    "an interface's parent": `export interface api extends T {}`,
    "a type alias": `export type api = ReadonlyArray<T>;`,
    "a type parameter's constraint": `export function api<A extends T>(a: A): void {}`,
    "a type parameter's default": `export type api<A = T> = A;`,
    "a conditional type": `export type api<A> = A extends T ? 1 : 2;`,
    "a method's parameter": `export class api { run(x: T): void {} }`,
    "a property": `export class api { readonly x: T = load(); }`,
    "a protected member": `export class api { protected x: T = load(); }`,
    "an accessor": `export class api { get x(): T { return load(); } }`,
    "a constructor's parameter": `export class api { constructor(readonly x: T) {} }`,
    "an export list": `export type { T as api };`,
    "a default export": `export default (x: T): void => {};`,
    "a method in an object": `export const api = { run(x: T): void {} };`,
    "a namespace's member": `export declare namespace api { const x: T; }`,
  };
  /** How \`T\` leads to \`SEEN\`, the text that differs between the two versions. */
  const ROUTES: Readonly<Record<string, string>> = {
    "a private type": `type T = { a: SEEN };`,
    "a private interface": `interface T { a: SEEN }`,
    "a private class": `class T { a!: SEEN; }`,
    "two steps": `type T = { deep: Inner }; interface Inner { a: SEEN }`,
    "a type that leads to itself": `type T = { next?: T; other: U }; type U = { back?: T; a: SEEN };`,
    "a parent": `interface T extends Base {} interface Base { a: SEEN }`,
    "the type of a value": `type T = typeof seed; const seed = { a: null as SEEN };`,
    "the result of a function": `type T = ReturnType<typeof seed>; function seed(): { a: SEEN } { return load(); }`,
    "an import from elsewhere": `import type { T } from "./SEEN.ts";`,
    "a renamed import": `import type { SEEN as T } from "./types.ts";`,
  };

  it.each(
    Object.keys(PLACES).flatMap((place) => Object.keys(ROUTES).map((route) => [place, route])),
  )("sees a change in %s through %s", (place, route) => {
    const version = (seen: string) =>
      `export {};\n${ROUTES[route]!.replaceAll("SEEN", seen)}\n${PLACES[place]}\n`;
    const name = place === "a default export" ? "default" : "api";
    expect(diffPublicExportsDetailed("src/a.ts", version("one"), version("two"))).toEqual({
      changes: [{ path: "src/a.ts", name, change: "signature_changed" }],
      uninspected: false,
    });
    expect(diffPublicExportsDetailed("src/a.ts", version("one"), version("one"))).toEqual({
      changes: [],
      uninspected: false,
    });
  });

  it("leaves out what users cannot reach", () => {
    const version = (seen: string) => `
      import { ${seen} } from "./${seen}.ts";
      type Unused = ${seen};
      function helper(x: ${seen}): ${seen} { return x; }
      export function run(name: string): number { const x: ${seen} = helper(1); return x; }
      export class Box {
        #hidden: ${seen} = 1;
        private secret: ${seen} = 1;
        static { ${seen}(); }
        open(): void { ${seen}(); }
      }
    `;
    expect(diffPublicExportsDetailed("src/a.ts", version("one"), version("two"))).toEqual({
      changes: [],
      uninspected: false,
    });
  });

  it("takes a label for no use of the name", () => {
    const version = (seen: string) =>
      `const id = ${seen};\nexport interface User { id: string }\nexport const of = (x: User) => x.id;\n`;
    expect(diffPublicExports("src/a.ts", version("1"), version("2"))).toEqual([]);
  });

  it("tells const, let and var apart, and types from values", () => {
    for (const [base, head] of [
      ["export const a = 1", "export let a = 1"],
      ["export { a } from './a.ts'", "export type { a } from './a.ts'"],
      ["export { a } from './a.ts'", "export { type a } from './a.ts'"],
      ["export * from './a.ts'", "export type * from './a.ts'"],
    ] as const) {
      expect(diffPublicExports("src/a.ts", base, head)).toHaveLength(1);
    }
  });

  it("gives up on CommonJS, by its extension or by what it uses", () => {
    for (const path of ["src/a.cjs", "src/a.cts"]) {
      expect(diffPublicExportsDetailed(path, `const a = 1;`, `const a = 1;`)).toEqual(UNINSPECTED);
    }
    expect(diffPublicExports("src/a.d.cts", ``, `export declare const a: 1;`)).toHaveLength(1);
    for (const use of [`\\u0065xports.a = 1`, `module["exports"] = 1`, `module[key] = 1`]) {
      expect(diffPublicExportsDetailed("src/a.js", undefined, use)).toEqual(UNINSPECTED);
    }
    for (const other of [
      `const a = { exports: 10n, module: 1 };\nexport {};`,
      `class A { a = this; }\nexport {};`,
      `function f() { return arguments; }\nexport {};`,
    ]) {
      expect(diffPublicExportsDetailed("src/a.ts", undefined, other)).toEqual({
        changes: [],
        uninspected: false,
      });
    }
  });

  it.each([
    `globalThis.module.exports = { a: 1 };`,
    `global["module"].exports = { a: 1 };`,
    `const m = module; m.exports = { a: 1 };`,
    `Object.defineProperty(module, "exports", { value: 1 });`,
    `const { exports: e } = module; e.a = 1;`,
    `this.exports.a = 1;`,
    `this.a = 1;`,
    `(() => { this.a = 1; })();`,
    `arguments[0].a = 1;`,
  ])("gives up on CommonJS that reaches its exports another way: %s", (use) => {
    for (const path of ["src/a.js", "src/a.ts"]) {
      expect(diffPublicExportsDetailed(path, use, use.replace("1", "2"))).toEqual(UNINSPECTED);
    }
  });

  it.each([
    `import type { A } from "./b.ts";`,
    `export type A = 1;`,
    `export type { A } from "./b.ts";`,
    `export type * from "./b.ts";`,
    `export interface A {}`,
    `export default interface A {}`,
    `export declare const a: 1;`,
    `export namespace N { export type A = 1; }`,
  ])("does not take a file for a module by what is gone when it runs: %s", (type) => {
    const at = (value: number) => `${type}\nthis.a = ${value};`;
    expect(diffPublicExportsDetailed("src/a.ts", at(1), at(2))).toEqual(UNINSPECTED);
    expect(
      diffPublicExportsDetailed("src/a.ts", `export {};\n${at(1)}`, `export {};\n${at(2)}`),
    ).toEqual({ changes: [], uninspected: false });
  });

  it("finds no change where nothing can export: types alone, and scripts that are modules by name", () => {
    for (const [path, source] of [
      ["src/a.ts", `import type { A } from "./b.ts";\ntype B = A;\nexport interface C {}`],
      ["src/a.ts", `interface A {}\ndeclare const a: A;`],
      ["src/a.d.ts", `interface A {}\ndeclare const a: A;`],
      ["src/a.mts", `this.a = 1;`],
      ["src/a.mjs", `this.a = 1;`],
    ] as const) {
      expect(diffPublicExportsDetailed(path, source, `${source}\n`)).toEqual({
        changes: [],
        uninspected: false,
      });
    }
  });

  it("reads each file in the language its whole extension names", () => {
    const cast = `export const a = <T>b;`;
    const element = `export const a = <p>it's</p>;`;
    const untyped = `export const a: number;`;
    for (const [source, readable, not] of [
      [cast, ["a.ts", "a.mts", "a.tsx.ts", "a.js.ts", "a.jsx.ts"], ["a.tsx", "A.TSX", "a.js"]],
      [element, ["a.tsx", "A.TSX", "a.js", "A.JS", "a.mjs", "a.jsx"], ["a.ts", "a.tsx.ts"]],
      [untyped, ["a.d.ts", "A.D.TS", "a.d.mts", "a.d.cts", "A.D.CTS"], ["a.ts", "a.d.ts.ts"]],
    ] as const) {
      for (const path of readable)
        expect(diffPublicExports(path, "", source), path).toHaveLength(1);
      for (const path of not) {
        expect(diffPublicExportsDetailed(path, "", source), path).toEqual(UNINSPECTED);
      }
    }
    expect(isExportInspectablePath("A.TS")).toBe(true);
  });

  it("gives up on a CommonJS file by its whole extension, even where it exports", () => {
    const at = (path: string) =>
      diffPublicExportsDetailed(path, `export const a = 1;`, `export const a = 2;`);
    for (const path of ["a.cjs", "a.cts", "A.CJS", "A.CTS", "a.d.cts.cjs"]) {
      expect(at(path), path).toEqual(UNINSPECTED);
    }
    for (const path of ["a.cjs.ts", "a.d.cts", "A.D.CTS"]) {
      expect(at(path), path).toMatchObject({ changes: [{ name: "a" }], uninspected: false });
    }
  });

  it("gives up on a module that names CommonJS's variables, and on no name like them", () => {
    const using = (use: string) =>
      diffPublicExportsDetailed("a.ts", `export const a = 1;`, `export const a = 2;\n${use}`);
    for (const use of [`module.exports.b = 1;`, `fill(exports);`, `module.b = 1n;`]) {
      expect(using(use), use).toEqual(UNINSPECTED);
    }
    for (const use of [`modules.b = 1;`, `submodule();`, `exports_();`, `reexports();`]) {
      expect(using(use), use).toMatchObject({ changes: [{ name: "a" }], uninspected: false });
    }
  });

  it("finds no change in a script only where its whole extension says it is a module", () => {
    const at = (path: string, source: string) => diffPublicExportsDetailed(path, source, source);
    expect(at("A.MJS", `this.a = 1;`)).toEqual({ changes: [], uninspected: false });
    expect(at("a.mjs.ts", `this.a = 1;`)).toEqual(UNINSPECTED);
    // `export =` is how TypeScript writes CommonJS, and a declaration file runs nothing.
    const assigned = `declare const a: 1;\nexport = a;`;
    expect(at("a.ts", assigned)).toEqual(UNINSPECTED);
    expect(at("a.d.ts", assigned)).toEqual({ changes: [], uninspected: false });
  });

  it("gives up when only one of the versions is a script", () => {
    const [script, module] = [`this.a = 1;`, `this.a = 1;\nexport {};`];
    expect(diffPublicExportsDetailed("a.ts", script, module)).toEqual(UNINSPECTED);
    expect(diffPublicExportsDetailed("a.ts", module, script)).toEqual(UNINSPECTED);
  });

  it("names what a file declares for others: a global, another module, a namespace", () => {
    const names = (path: string, source: string) =>
      diffPublicExports(path, `export {};`, `export {};\n${source}`).map(({ name }) => name);
    expect(names("a.ts", `declare global { interface Window { a: 1 } }`)).toEqual(["global"]);
    expect(names("a.ts", `declare module "b" { const a: 1; }`)).toEqual(["module:b"]);
    expect(names("a.ts", `namespace Own { export const a = 1; }`)).toEqual([]);
    expect(names("a.d.ts", `export as namespace Lib;`)).toEqual(["as namespace Lib"]);
  });

  it("sees each word that changes a signature", () => {
    for (const [base, head] of [
      [`export interface A { a: 1 }`, `export interface A { a?: 1 }`],
      [`export interface A { a: 1 }`, `export interface A { readonly a: 1 }`],
      [`export class A { a = 1 }`, `export class A { static a = 1 }`],
      [`export function a() {}`, `export async function a() {}`],
      [`export function a() {}`, `export function* a() {}`],
      // One number to JavaScript, two texts.
      [`export const a = 9007199254740992`, `export const a = 9007199254740993`],
      [`export const a = 1n`, `export const a = 2n`],
    ] as const) {
      expect(diffPublicExports("a.ts", base, head), head).toHaveLength(1);
    }
  });

  it("sees no change in quotes, parentheses, an arrow's kind of body or a member's name", () => {
    for (const [base, head] of [
      [`export const a = 'b'`, `export const a = "b"`],
      [`export const a = (b as C).d`, `export const a = ((b as C)).d`],
      [`export const a = () => 1`, `export const a = () => { return 1; }`],
      [`type T = 1; export const a = b.T`, `type T = 2; export const a = b.T`],
    ] as const) {
      expect(diffPublicExportsDetailed("a.ts", base, head), head).toEqual({
        changes: [],
        uninspected: false,
      });
    }
  });

  it("gives up on a tree deeper than the stack", () => {
    const deep = `export const a = ${"1+".repeat(200_000)}1;`;
    expect(diffPublicExportsDetailed("a.ts", `export const a = 1;`, deep)).toEqual(UNINSPECTED);
  });

  it("gives up on names that lead to each other too often, and soon", () => {
    const n = 3_000;
    const chain = Array.from({ length: n }, (_, i) => `export type T${i} = [T${(i + 1) % n}];`);
    const started = performance.now();
    expect(diffPublicExportsDetailed("src/a.ts", undefined, chain.join("\n"))).toEqual(UNINSPECTED);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
