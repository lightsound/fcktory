import { describe, expect, it } from "@effect/vitest";
import fc from "fast-check";
import { parseSync } from "oxc-parser";
import {
  isCommentedOutCode,
  isProtectedComment,
  scanCommentedOutCode,
  stripCommentedOutCode,
} from "../../scripts/hygiene/comment-hygiene.ts";

const scan = (source: string, fileName = "a.ts") => scanCommentedOutCode(source, fileName);
const strip = (source: string, fileName = "a.ts") => stripCommentedOutCode(source, fileName);
const line = (value: string) => ({ type: "Line" as const, value, start: 0, end: 0 });
const block = (value: string) => ({ type: "Block" as const, value, start: 0, end: 0 });

/** The parsed program without offsets or comments, so only the code itself is compared. */
const ast = (source: string): unknown => {
  const result = parseSync("a.ts", source);
  expect(result.errors).toEqual([]);
  return JSON.parse(
    JSON.stringify(result.program, (key, value: unknown) =>
      key === "start" || key === "end" ? undefined : value,
    ),
  );
};

describe("isProtectedComment", () => {
  it.each([
    block("* JSDoc"),
    block("! keep me"),
    line(" @license MIT"),
    line(" @preserve"),
    line(" Copyright 2026 fcktory"),
    line(" SPDX-License-Identifier: MIT"),
    line(" @ts-expect-error"),
    line(" @ts-ignore"),
    line(" @ts-nocheck"),
    line(" @ts-check"),
    line(" oxlint-disable-next-line no-console"),
    line(" eslint-disable"),
    line(" eslint-enable"),
    block(" v8 ignore next "),
    block(" c8 ignore start "),
    block(" istanbul ignore else "),
    line('/ <reference types="node" />'),
    line('/<reference types="node" />'),
    line("/  <reference with two spaces"),
    line('/ <amd-module name="x" />'),
    block(" @__PURE__ "),
    block(" #__NO_SIDE_EFFECTS__ "),
    block(" @vite-ignore "),
    line(" prettier-ignore"),
    line(" oxfmt-ignore"),
    line(" biome-ignore lint: reason"),
    line(" fallow-ignore-next-line"),
    line(" mutator-critical"),
    line(" #region setup"),
    line(" #endregion"),
    line("#region tight"),
    block(" @jsxImportSource preact "),
    block(" @jsx h "),
  ])("protects %j", (comment) => {
    expect(isProtectedComment(comment)).toBe(true);
  });

  it.each([
    line(" const x = 1;"),
    block(" foo(); "),
    line(" a note about licenses in general"),
    line(" see the region below"),
    line(" ts-ignore is discouraged"),
    line(" x ! y"),
    line("* not a block"),
    line("!not a block"),
    line(" @LICENSE is not the tag"),
    line(" @PRESERVE is not the tag"),
    block(" v8  ignore with two spaces "),
    line(" a / <reference to something"),
    line("/ reference without a bracket"),
    line(" see #region"),
  ])("does not protect %j", (comment) => {
    expect(isProtectedComment(comment)).toBe(false);
  });
});

describe("isCommentedOutCode", () => {
  it.each([
    "const x = 1;",
    "let y;",
    "function f() {}",
    "class A {}",
    "type A = string;",
    "interface A { a: string }",
    "enum E { A }",
    "namespace N {}",
    "import x from 'y';",
    "export { a };",
    "export default a;",
    "export * from 'm';",
    "if (a) { b(); }",
    "for (;;) {}",
    "for (const k in o) {}",
    "for (const v of xs) {}",
    "while (a) {}",
    "do {} while (a);",
    "switch (a) {}",
    "try { a(); } catch {}",
    "return x;",
    "throw new Error('x');",
    "{ a(); }",
    "outer: for (;;) {}",
    "outer: for (const k in o) {}",
    "outer: for (const v of xs) {}",
    "outer: while (a) {}",
    "outer: do {} while (a);",
    "foo();",
    "new Thing();",
    "x = y;",
    "i++;",
    "await load();",
    "yield value;",
    "a?.b();",
    "tag`template`;",
    "; foo();",
    "f(); outer://x\nfor (;;) {}",
    "new Thing()",
    "a.b()",
    "a\n  .b()",
    "a.\nb();",
    "a?.();",
    "f<T>();",
    "(a)();",
    "O(1);",
    "TODO();",
    "TODO(OWNER);",
    "Todo(OWNER)",
    "f(n)",
    "Ok(n)",
    'foo.bar("日本");',
    'foo("日本").bar();',
    '(foo("日本")).bar();',
    "let a = 1",
    "let a, b = 1",
    "return",
    "return foo()",
    "throw new Error('x')",
    "await load()",
    "yield load()",
    "a?.b.c();",
    'a.b("x. y");',
    "fO(n)",
  ])("detects code %j", (text) => {
    expect(isCommentedOutCode(text)).toBe(true);
  });

  it.each([
    "https://example.com",
    "see https://example.com/docs",
    "https://example.com\nfoo();",
    "Read / Write",
    "foo",
    "42",
    "'text'",
    "a.b",
    "a, b",
    "(a)",
    "a && b",
    "TODO: fix this later",
    "Example: foo()",
    "note: x = 1",
    "It's broken",
    "foo bar baz",
    "",
    ";",
    "const x = 1;\nplain words here",
    "const a;",
    "debugger;",
    "https://example.com\nfor (;;) {}",
    "HTTPS://EXAMPLE.COM\nfor (;;) {}",
    " https://example.com\n for (;;) {}",
    "}\nfoo();\nfunction x() {",
    "e.g. read()",
    "i.e. foo()",
    "e.g.\tread()",
    "a?. b()",
    "Cache (optional)",
    "Cache (optional);",
    "キャッシュ (任意)",
    "キャッシュ(任意)",
    "再試行 (最大3回)",
    "再試行(最大3回)",
    "再試行.run();",
    "(再試行)();",
    "O(n)",
    "O(1)",
    "O(n^2)",
    "TODO(OWNER)",
    "FIXME(OWNER)",
    "TODO(改修)",
    "NOTE(v5)",
    "HACK(x)",
    "TODO2(x)",
    "MY_TAG(x)",
    "new API",
    "new API;",
    "foo(new API);",
    "return early",
    "throw error",
    "await response",
    "yield value",
    "let user",
    "let a, b",
    "a?.b",
    "a?.b;",
    "foo();\n}\nfunction x() {",
    " foo();\n }\n function x() {",
  ])("ignores prose %j", (text) => {
    expect(isCommentedOutCode(text)).toBe(false);
  });

  it.each(["fn?. (optional)", "fn?.\t(optional)", "a.fn?. (x);"])(
    "ignores an optional call spelled with a space after ?. in %j",
    (text) => {
      expect(isCommentedOutCode(text)).toBe(false);
    },
  );

  it("still accepts an optional call written as code", () => {
    expect(isCommentedOutCode("fn?.(x);")).toBe(true);
    expect(isCommentedOutCode("fn?.<T>(x);")).toBe(true);
  });

  it("requires every statement to be code", () => {
    expect(isCommentedOutCode("foo();\nbar")).toBe(false);
    expect(isCommentedOutCode("foo();\nbar();")).toBe(true);
  });
});

describe("scanCommentedOutCode", () => {
  it("joins adjacent own-line comments into one block", () => {
    const source = "// if (ready) {\n//   run();\n// }\nexport const a = 1;\n";
    expect(scan(source)).toEqual([
      { start: 0, end: 32, line: 1, text: " if (ready) {\n   run();\n }" },
    ]);
  });

  it("joins comments across indentation and CRLF line breaks", () => {
    const source = "  // if (a) {\r\n  //   b();\r\n  // }\r\n";
    expect(scan(source).map((found) => found.text)).toEqual([" if (a) {\n   b();\n }"]);
  });

  it("keeps a trailing comment separate from the following comment", () => {
    const source = "const a = 1; // a.b()\n// foo bar\n";
    expect(scan(source)).toEqual([{ start: 13, end: 21, line: 1, text: " a.b()" }]);
  });

  it("does not join a trailing comment onto a preceding own-line block", () => {
    const source = "// const x = 1;\nlet y = 2; // y++;\n";
    expect(scan(source).map((found) => found.line)).toEqual([1, 2]);
  });

  it("does not join comments separated by a blank line", () => {
    const source = "// if (a) {\n\n// }\n";
    expect(scan(source)).toEqual([]);
  });

  it("does not join comments separated by code", () => {
    const source = "// foo(\nlet a = 1;\n// );\n";
    expect(scan(source)).toEqual([]);
  });

  it("splits blocks at a protected comment", () => {
    const source = "// if (a) {\n// @ts-expect-error\n// }\n";
    expect(scan(source)).toEqual([]);
  });

  it("closes a pending line block before a block comment", () => {
    const source = "// foo();\n/* bar(); */\n";
    expect(scan(source).map((found) => found.text)).toEqual([" foo();", " bar(); "]);
  });

  it("strips the leading stars of block comment lines", () => {
    const source = "/*\n * if (a) {\n *   b();\n * }\n */\n";
    expect(scan(source)).toHaveLength(1);
  });

  it("strips leading stars and one following space from block comment lines", () => {
    const source = "/*\n* foo();\n *bar();\n *   baz(a * b);\n c(d * e);\n */\n";
    expect(scan(source).map((found) => found.text)).toEqual([
      "\nfoo();\nbar();\n  baz(a * b);\n c(d * e);\n ",
    ]);
  });

  it("keeps a lone star line inside a block comment", () => {
    expect(scan("/* a */\n")).toEqual([]);
    expect(scan("/*\n*/\n")).toEqual([]);
  });

  it("reports the 1-based line of each block", () => {
    const source = "export const a = 1;\n\n// foo();\n";
    expect(scan(source)[0]?.line).toBe(3);
  });

  it("never reports protected comments or prose", () => {
    const source = [
      "/** const doc = 1; */",
      "// @ts-expect-error",
      "// https://example.com",
      "// Read / Write",
      "// TODO: fix this later",
      "export const a = 1;",
      "",
    ].join("\n");
    expect(scan(source)).toEqual([]);
  });

  it("accepts a custom file name", () => {
    expect(scan("// foo();\n", "custom.tsx")).toHaveLength(1);
  });
});

describe("stripCommentedOutCode", () => {
  it("removes whole lines owned by a commented-out block", () => {
    const source = "const a = 1;\n// const dead = 1;\n// dead++;\nconst b = 2;\n";
    expect(strip(source)).toBe("const a = 1;\nconst b = 2;\n");
  });

  it("removes a trailing comment and its leading whitespace only", () => {
    expect(strip("const a = 1;  \t// foo();\nconst b = 2;\n")).toBe("const a = 1;\nconst b = 2;\n");
  });

  it("removes a commented-out block on the last line without a newline", () => {
    expect(strip("const a = 1;\n// foo();")).toBe("const a = 1;\n");
  });

  it("replaces a block comment that shares its line with code by one space", () => {
    expect(strip("call(/* x = 1; */ 2);\n")).toBe("call(  2);\n");
  });

  it.each([
    ["return /* dead(); */value;", "return  value;"],
    ["return a +/* dead(); */++b;", "return a + ++b;"],
    ["a + /* x(); */+b", "a +  +b"],
    ["return /*\n dead();\n*/ 42;", "return \n 42;"],
    ["return /*\r\n dead();\r\n*/ 42;", "return \n 42;"],
    ["return /*\r dead();\r*/ 42;", "return \n 42;"],
    ["return /*\u2028dead();*/ 42;", "return \n 42;"],
    ["return /*\u2029dead();*/ 42;", "return \n 42;"],
    ["x; /* foo(); */\n", "x;  \n"],
  ])("never joins tokens or changes semicolon insertion in %j", (source, stripped) => {
    expect(strip(source)).toBe(stripped);
  });

  it("removes a block comment on its own line including its indentation", () => {
    expect(strip("{\n  /* foo(); */\n  bar;\n}\n")).toBe("{\n  bar;\n}\n");
  });

  it("keeps code that follows a block comment on the same line", () => {
    expect(strip("  /* foo(); */ bar();\n")).toBe("    bar();\n");
  });

  it("removes an own-line comment followed only by trailing spaces", () => {
    expect(strip("x;\n/* foo(); */  \ny;\n")).toBe("x;\ny;\n");
  });

  it("keeps protected comments, URLs and prose untouched", () => {
    const source = [
      "/** const doc = 1; */",
      "// @ts-expect-error",
      "// https://example.com",
      "// Read / Write",
      "export const a = 1;",
      "",
    ].join("\n");
    expect(strip(source)).toBe(source);
  });

  it("returns the source itself when nothing is found", () => {
    const source = "export const a = 1;\n";
    expect(strip(source, "a.ts")).toBe(source);
  });

  it("reaches a fixed point when removal makes new blocks adjacent", () => {
    const source = "// foo(\n/* bar(); */\n// );\n";
    expect(strip(source)).toBe("");
  });

  it.each([
    "function f(a: number, b: number) {\n  return /* dead(); */a;\n}\n",
    "function f(a: number, b: number) {\n  return a +/* dead(); */++b;\n}\n",
    "const g = (a: number, b: number) => a + /* x(); */+b;\n",
    "function h() {\n  return /*\n dead();\n*/ 42;\n}\n",
    "function k() {\n  return /*\r dead();\r*/ 42;\n}\n",
    "function l() {\n  return /*\u2028dead();*/ 42;\n}\n",
    "function m() {\n  return /*\u2029dead();*/ 42;\n}\n",
    "const a = 1; // a++;\n// const dead = 1;\nexport { a };\n",
    "call(/* x = 1; */ 2);\n  /* foo(); */ bar();\n",
  ])("keeps the program's AST, without positions, unchanged for %j", (source) => {
    const stripped = strip(source);
    expect(stripped).not.toBe(source);
    expect(ast(stripped)).toEqual(ast(source));
  });

  it("is idempotent and leaves nothing to scan", () => {
    const sources = fc
      .array(
        fc.constantFrom(
          "export const a = 1;",
          "// const dead = 1;",
          "// dead++;",
          "// https://example.com",
          "// Read / Write",
          "// TODO: later",
          "/** keep() */",
          "// @ts-expect-error",
          "/* foo(); */",
          "let b = 2; // b++;",
          "",
        ),
        { maxLength: 12 },
      )
      .map((lines) => lines.join("\n"));
    fc.assert(
      fc.property(sources, (source) => {
        const once = strip(source);
        expect(strip(once)).toBe(once);
        expect(scan(once)).toEqual([]);
      }),
      { seed: 20261218, numRuns: 200 },
    );
  });
});

/** ECMA-262 §12.3 line terminators other than LF, which a comment may end with. */
const TERMINATORS = [
  ["CRLF", "\r\n"],
  ["CR", "\r"],
  ["LS (U+2028)", "\u2028"],
  ["PS (U+2029)", "\u2029"],
] as const;

describe.each(TERMINATORS)("line terminator %s", (_name, terminator) => {
  const lines = (...parts: ReadonlyArray<string>) => parts.join(terminator);

  it("joins adjacent own-line comments into one block on the first line", () => {
    const found = scan(lines("export const a = 1;", "// if (ready) {", "//   run();", "// }", ""));
    expect(found.map(({ line, text }) => ({ line, text }))).toEqual([
      { line: 2, text: " if (ready) {\n   run();\n }" },
    ]);
  });

  it("removes every line owned by a commented-out block", () => {
    const source = lines("const a = 1;", "// const dead = 1;", "// dead++;", "const b = 2;", "");
    expect(strip(source)).toBe(lines("const a = 1;", "const b = 2;", ""));
  });

  it("removes an own-line block comment with its line", () => {
    expect(strip(lines("x;", "  /* foo(); */", "y;", ""))).toBe(lines("x;", "y;", ""));
  });

  it("strips the leading star of every block comment line", () => {
    const source = lines("/*", " * if (a) {", " *   b();", " * }", " */", "");
    expect(scan(source)).toHaveLength(1);
  });

  it("splits block comment lines before judging them", () => {
    expect(scan(`/* foo();${terminator}https://example.com */\n`)).toEqual([]);
  });

  it("scans and strips exactly as with LF line breaks", () => {
    const sources = fc.array(
      fc.constantFrom(
        "export const a = 1;",
        "// const dead = 1;",
        "// dead++;",
        "// if (a) {",
        "//   b();",
        "// }",
        "// https://example.com",
        "// Read / Write",
        "/** keep() */",
        "/* foo(); */",
        "  /* bar(); */",
        "let b = 2; // b++;",
        "",
      ),
      { maxLength: 12 },
    );
    fc.assert(
      fc.property(sources, (parts) => {
        const lf = parts.join("\n");
        const other = parts.join(terminator);
        const located = (source: string) => scan(source).map(({ line, text }) => ({ line, text }));
        expect(located(other)).toEqual(located(lf));
        expect(strip(other)).toBe(strip(lf).split("\n").join(terminator));
      }),
      { seed: 20261219, numRuns: 200 },
    );
  });
});
