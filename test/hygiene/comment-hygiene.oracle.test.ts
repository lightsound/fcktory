import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import {
  isCommentedOutCode,
  isProtectedComment,
  scanCommentedOutCode,
  stripCommentedOutCode,
  type CommentedOutCode,
} from "../../scripts/hygiene/comment-hygiene.ts";

const AUTHORITY =
  "scripts/hygiene/comment-hygiene.ts (oxc-parser + magic-string two-stage comment hygiene) and the M1 Phase 1 brief §1-3";

/** Production errors are observations: the laws below never allow one. */
const attempt = <A>(run: () => A): A | { readonly error: string } => {
  try {
    return run();
  } catch (error) {
    return { error: String(error) };
  }
};

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

interface ProtectedCase {
  readonly type: "Line" | "Block";
  readonly value: string;
  readonly protected: boolean;
}

const keep = (type: "Line" | "Block", value: string): ProtectedCase => ({
  type,
  value,
  protected: true,
});
const drop = (type: "Line" | "Block", value: string): ProtectedCase => ({
  type,
  value,
  protected: false,
});

const protectedCases: ReadonlyArray<ProtectedCase> = [
  keep("Block", "* JSDoc"),
  keep("Block", "! keep me"),
  keep("Line", " @license MIT"),
  keep("Line", " @preserve"),
  keep("Line", " Copyright 2026 fcktory"),
  keep("Line", " copyright notice"),
  keep("Line", " SPDX-License-Identifier: MIT"),
  keep("Line", " @ts-expect-error"),
  keep("Line", " @ts-ignore"),
  keep("Line", " @ts-nocheck"),
  keep("Line", " @ts-check"),
  keep("Line", " oxlint-disable-next-line no-console"),
  keep("Line", " oxlint-enable"),
  keep("Line", " eslint-disable"),
  keep("Line", " eslint-enable"),
  keep("Block", " v8 ignore next "),
  keep("Block", " c8 ignore start "),
  keep("Block", " istanbul ignore else "),
  keep("Line", '/ <reference types="node" />'),
  keep("Line", '/<reference types="node" />'),
  keep("Line", "/  <reference with two spaces"),
  keep("Line", '/ <amd-module name="x" />'),
  keep("Line", '/ <amd-dependency path="x" />'),
  keep("Block", " @__PURE__ "),
  keep("Block", " #__PURE__ "),
  keep("Block", " @__NO_SIDE_EFFECTS__ "),
  keep("Block", " @vite-ignore "),
  keep("Line", " prettier-ignore"),
  keep("Line", " oxfmt-ignore"),
  keep("Line", " biome-ignore lint: reason"),
  keep("Line", " fallow-ignore-next-line"),
  keep("Line", " mutator-critical"),
  keep("Line", " #region setup"),
  keep("Line", " #endregion"),
  keep("Line", "#region tight"),
  keep("Block", " @jsx h "),
  keep("Block", " @jsxImportSource preact "),
  keep("Block", " @jsxRuntime classic "),
  keep("Block", " @jsxFrag Fragment "),
  drop("Line", " const x = 1;"),
  drop("Block", " foo(); "),
  drop("Line", " a note about licenses in general"),
  drop("Line", " see the region below"),
  drop("Line", " ts-ignore is discouraged"),
  drop("Line", " x ! y"),
  drop("Line", "* not a block"),
  drop("Line", "!not a block"),
  drop("Line", " @LICENSE is not the tag"),
  drop("Line", " @PRESERVE is not the tag"),
  drop("Block", " v8  ignore with two spaces "),
  drop("Line", " a / <reference to something"),
  drop("Line", "/ reference without a bracket"),
  drop("Line", " see #region"),
  drop("Line", " __PURE__ without a marker"),
  drop("Line", " jsx is a syntax"),
];

oracleProperty({
  id: "protected-comments",
  law: {
    statement:
      "For every comment, it is protected exactly when it is a JSDoc or `/*!` block, a license notice (@license, @preserve, Copyright, SPDX-License-Identifier), or a tool directive (TypeScript pragmas, oxlint/eslint, v8/c8/istanbul ignore, triple-slash directives with or without a space before `<`, pure annotations, vite/formatter/fallow/mutator directives, #region, JSX pragmas).",
    authority: AUTHORITY,
    limits: "Directive spellings outside this list are not protected.",
  },
  histories: protectedCases,
  label: (plan) => `${plan.type}:${JSON.stringify(plan.value)}`,
  model: (plan) => plan.protected,
  driver: (plan, observe) => {
    observe(
      "protected",
      attempt(() => isProtectedComment({ type: plan.type, value: plan.value, start: 0, end: 0 })),
    );
  },
  check: (_plan, trace, expected) =>
    differs("protected", "protection", valueAt(trace, "protected"), expected) ?? pass,
  owns: ["scripts/hygiene/comment-hygiene.ts#isProtectedComment"],
});

interface CodeCase {
  readonly text: string;
  readonly code: boolean;
}

const code = (text: string): CodeCase => ({ text, code: true });
const prose = (text: string): CodeCase => ({ text, code: false });

const codeCases: ReadonlyArray<CodeCase> = [
  code("const x = 1;"),
  code("let y;"),
  code("function f() {}"),
  code("class A {}"),
  code("type A = string;"),
  code("interface A { a: string }"),
  code("enum E { A }"),
  code("namespace N {}"),
  code("import x from 'y';"),
  code("export { a };"),
  code("export default a;"),
  code("export * from 'm';"),
  code("if (a) { b(); }"),
  code("for (;;) {}"),
  code("for (const k in o) {}"),
  code("for (const v of xs) {}"),
  code("while (a) {}"),
  code("do {} while (a);"),
  code("switch (a) {}"),
  code("try { a(); } catch {}"),
  code("return x;"),
  code("throw new Error('x');"),
  code("{ a(); }"),
  code("outer: for (;;) {}"),
  code("outer: for (const k in o) {}"),
  code("outer: for (const v of xs) {}"),
  code("outer: while (a) {}"),
  code("outer: do {} while (a);"),
  code("foo();"),
  code("new Thing();"),
  code("x = y;"),
  code("i++;"),
  code("await load();"),
  code("yield value;"),
  code("a?.b();"),
  code("tag`template`;"),
  code("; foo();"),
  code("foo();\nbar();"),
  code(" const dead = 1;\n dead++;"),
  code("f(); outer://x\nfor (;;) {}"),
  code("yield = 1;"),
  prose("https://example.com"),
  prose("see https://example.com/docs"),
  prose("https://example.com\nfoo();"),
  prose("https://example.com\nfor (;;) {}"),
  prose("HTTPS://EXAMPLE.COM\nfor (;;) {}"),
  prose(" https://example.com\n for (;;) {}"),
  prose("git+ssh://host/repo\nfor (;;) {}"),
  prose("Read / Write"),
  prose("foo"),
  prose("42"),
  prose("'text'"),
  prose("a.b"),
  prose("a, b"),
  prose("(a)"),
  prose("a && b"),
  prose("TODO: fix this later"),
  prose("Example: foo()"),
  prose("note: x = 1"),
  prose("It's broken"),
  prose("foo bar baz"),
  prose(""),
  prose(";"),
  prose("const x = 1;\nplain words here"),
  prose("foo();\nbar"),
  prose("TODO: later\ndead++;"),
  prose("const a;"),
  prose("debugger;"),
  prose("}\nfoo();\nfunction x() {"),
  code("new Thing()"),
  code("a.b()"),
  code("a\n  .b()"),
  code("a.\nb();"),
  code("a?.();"),
  code("f<T>();"),
  code("(a)();"),
  code("O(1);"),
  code("TODO();"),
  code("TODO(OWNER);"),
  code("Todo(OWNER)"),
  code("f(n)"),
  code("Ok(n)"),
  code('foo.bar("日本");'),
  code('foo("日本").bar();'),
  code('(foo("日本")).bar();'),
  code("let a = 1"),
  code("let a, b = 1"),
  code("return"),
  code("return foo()"),
  code("throw new Error('x')"),
  code("await load()"),
  code("yield load()"),
  code("a?.b.c();"),
  code('a.b("x. y");'),
  code("fO(n)"),
  prose("e.g. read()"),
  prose("i.e. foo()"),
  prose("e.g.\tread()"),
  prose("a?. b()"),
  prose("Cache (optional)"),
  prose("Cache (optional);"),
  prose("キャッシュ (任意)"),
  prose("キャッシュ(任意)"),
  prose("再試行 (最大3回)"),
  prose("再試行(最大3回)"),
  prose("再試行.run();"),
  prose("(再試行)();"),
  prose("O(n)"),
  prose("O(1)"),
  prose("O(n^2)"),
  prose("TODO(OWNER)"),
  prose("FIXME(OWNER)"),
  prose("TODO(改修)"),
  prose("NOTE(v5)"),
  prose("HACK(x)"),
  prose("TODO2(x)"),
  prose("MY_TAG(x)"),
  prose("new API"),
  prose("new API;"),
  prose("foo(new API);"),
  prose("return early"),
  prose("throw error"),
  prose("await response"),
  prose("yield value"),
  prose("let user"),
  prose("let a, b"),
  prose("a?.b"),
  prose("a?.b;"),
  prose("fn?. (optional)"),
  prose("a.fn?.\t(x);"),
  prose("foo();\n}\nfunction x() {"),
  prose(" foo();\n }\n function x() {"),
];

oracleProperty({
  id: "code-classification",
  law: {
    statement:
      "For every comment body, it is commented-out code exactly when no line starts with a URL, and it parses without a single error (as a module, or else as an async generator body (so `yield = 1;` is module code)) into one or more statements that are all declarations, control statements, labeled loops, or effectful expressions (call, new, assignment, update, await, yield, optional call, tagged template), with the async generator wrapper parsing as exactly one statement; prose spelled like code is never code: a `new` without an argument list, a `.` or `?.` followed by a space or tab on the same line, a call whose callee is not immediately followed by `(`, `<` or `?.`, a call on a non-ASCII root name, and, without a closing `;`, a declaration with no initializer, a `return`/`throw`/`await`/`yield` of a single identifier, or a call whose callee is an all-capital tag (`O(n)`, `TODO(OWNER)`: a capital letter followed by capitals, digits or `_`).",
    authority: AUTHORITY,
    limits: "Bodies are judged as TypeScript; JSX-only fragments are outside this table.",
  },
  histories: codeCases,
  label: (plan) => JSON.stringify(plan.text),
  model: (plan) => plan.code,
  driver: (plan, observe) => {
    observe(
      "code",
      attempt(() => isCommentedOutCode(plan.text)),
    );
  },
  check: (_plan, trace, expected) =>
    differs("code", "classification", valueAt(trace, "code"), expected) ?? pass,
  owns: ["scripts/hygiene/comment-hygiene.ts#isCommentedOutCode"],
});

interface StripCase {
  readonly name: string;
  readonly source: string;
  readonly found: ReadonlyArray<CommentedOutCode>;
  readonly stripped: string;
}

const kept = (name: string, source: string): StripCase => ({
  name,
  source,
  found: [],
  stripped: source,
});

const stripCases: ReadonlyArray<StripCase> = [
  {
    name: "own-line block",
    source: "// if (ready) {\n//   run();\n// }\nexport const a = 1;\n",
    found: [{ start: 0, end: 32, line: 1, text: " if (ready) {\n   run();\n }" }],
    stripped: "export const a = 1;\n",
  },
  {
    name: "indented CRLF block",
    source: "  // if (a) {\r\n  //   b();\r\n  // }\r\n",
    found: [{ start: 2, end: 34, line: 1, text: " if (a) {\n   b();\n }" }],
    stripped: "",
  },
  {
    name: "trailing comment then prose",
    source: "const a = 1; // a.b()\n// foo bar\n",
    found: [{ start: 13, end: 21, line: 1, text: " a.b()" }],
    stripped: "const a = 1;\n// foo bar\n",
  },
  {
    name: "own-line then trailing",
    source: "// const x = 1;\nlet y = 2; // y++;\n",
    found: [
      { start: 0, end: 15, line: 1, text: " const x = 1;" },
      { start: 27, end: 34, line: 2, text: " y++;" },
    ],
    stripped: "let y = 2;\n",
  },
  kept("blank line splits", "// if (a) {\n\n// }\n"),
  kept("code splits", "// foo(\nlet a = 1;\n// );\n"),
  kept("directive splits", "// if (a) {\n// @ts-expect-error\n// }\n"),
  kept("prose joins code", "// TODO: later\n// dead++;\n"),
  {
    name: "line block before block comment",
    source: "// foo();\n/* bar(); */\n",
    found: [
      { start: 0, end: 9, line: 1, text: " foo();" },
      { start: 10, end: 22, line: 2, text: " bar(); " },
    ],
    stripped: "",
  },
  {
    name: "starred block comment",
    source: "/*\n* foo();\n *bar();\n *   baz(a * b);\n c(d * e);\n */\n",
    found: [{ start: 0, end: 52, line: 1, text: "\nfoo();\nbar();\n  baz(a * b);\n c(d * e);\n " }],
    stripped: "",
  },
  kept("prose block comments", "/* a */\n/*\n*/\n"),
  {
    name: "line number",
    source: "export const a = 1;\n\n// foo();\n",
    found: [{ start: 21, end: 30, line: 3, text: " foo();" }],
    stripped: "export const a = 1;\n\n",
  },
  kept(
    "protected and prose",
    "/** const doc = 1; */\n// @ts-expect-error\n// https://example.com\n// Read / Write\n// TODO: fix this later\nexport const a = 1;\n",
  ),
  {
    name: "whole lines",
    source: "const a = 1;\n// const dead = 1;\n// dead++;\nconst b = 2;\n",
    found: [{ start: 13, end: 42, line: 2, text: " const dead = 1;\n dead++;" }],
    stripped: "const a = 1;\nconst b = 2;\n",
  },
  {
    name: "trailing whitespace",
    source: "const a = 1;  \t// foo();\nconst b = 2;\n",
    found: [{ start: 15, end: 24, line: 1, text: " foo();" }],
    stripped: "const a = 1;\nconst b = 2;\n",
  },
  {
    name: "last line",
    source: "const a = 1;\n// foo();",
    found: [{ start: 13, end: 22, line: 2, text: " foo();" }],
    stripped: "const a = 1;\n",
  },
  {
    name: "inline block",
    source: "call(/* x = 1; */ 2);\n",
    found: [{ start: 5, end: 17, line: 1, text: " x = 1; " }],
    stripped: "call(  2);\n",
  },
  {
    name: "indented own-line block",
    source: "{\n  /* foo(); */\n  bar;\n}\n",
    found: [{ start: 4, end: 16, line: 2, text: " foo(); " }],
    stripped: "{\n  bar;\n}\n",
  },
  {
    name: "code after block",
    source: "  /* foo(); */ bar();\n",
    found: [{ start: 2, end: 14, line: 1, text: " foo(); " }],
    stripped: "    bar();\n",
  },
  {
    name: "own-line block with trailing spaces",
    source: "x;\n/* foo(); */  \ny;\n",
    found: [{ start: 3, end: 15, line: 2, text: " foo(); " }],
    stripped: "x;\ny;\n",
  },
  {
    name: "fixed point",
    source: "// foo(\n/* bar(); */\n// );\n",
    found: [{ start: 8, end: 20, line: 2, text: " bar(); " }],
    stripped: "",
  },
  kept("nothing to strip", "export const a = 1;\n"),
  {
    name: "inline block before an identifier",
    source: "return /* dead(); */value;",
    found: [{ start: 7, end: 20, line: 1, text: " dead(); " }],
    stripped: "return  value;",
  },
  {
    name: "inline block between + and ++",
    source: "return a +/* dead(); */++b;",
    found: [{ start: 10, end: 23, line: 1, text: " dead(); " }],
    stripped: "return a + ++b;",
  },
  {
    name: "inline block between + and unary +",
    source: "a + /* x(); */+b",
    found: [{ start: 4, end: 14, line: 1, text: " x(); " }],
    stripped: "a +  +b",
  },
  {
    name: "multi-line inline block keeps ASI",
    source: "return /*\n dead();\n*/ 42;",
    found: [{ start: 7, end: 21, line: 1, text: "\n dead();\n" }],
    stripped: "return \n 42;",
  },
  {
    name: "CR-only inline block keeps ASI",
    source: "return /*\r dead();\r*/ 42;",
    found: [{ start: 7, end: 21, line: 1, text: "\r dead();\r" }],
    stripped: "return \n 42;",
  },
  {
    name: "LINE SEPARATOR inline block keeps ASI",
    source: "return /*\u2028dead();*/ 42;",
    found: [{ start: 7, end: 19, line: 1, text: "\u2028dead();" }],
    stripped: "return \n 42;",
  },
  {
    name: "PARAGRAPH SEPARATOR inline block keeps ASI",
    source: "return /*\u2029dead();*/ 42;",
    found: [{ start: 7, end: 19, line: 1, text: "\u2029dead();" }],
    stripped: "return \n 42;",
  },
  {
    name: "inline block at line end",
    source: "x; /* foo(); */\n",
    found: [{ start: 3, end: 15, line: 1, text: " foo(); " }],
    stripped: "x;  \n",
  },
  {
    name: "early-closing wrapper",
    source: "// foo();\n// }\n// function x() {\n",
    found: [],
    stripped: "// foo();\n// }\n// function x() {\n",
  },
  kept(
    "prose spelled like code",
    "// e.g. read()\n// Cache (optional)\n// O(n)\n// new API\n// return early\n",
  ),
  kept("Japanese prose", "// キャッシュ (任意)\n// 再試行(最大3回)\n"),
  kept(
    "tagged work notes",
    "// TODO(OWNER)\n// FIXME(OWNER)\n// TODO(改修)\n// NOTE(v5)\n// HACK(x)\n",
  ),
];

oracleProperty({
  id: "strip-commented-out-code",
  law: {
    statement:
      "For every source, the scan reports each maximal run of adjacent own-line `//` comments (or each block comment, or each trailing comment) that is not protected and whose joined body is commented-out code, with its offsets, 1-based line and body; stripping removes exactly those comments (the whole line when the comment owns it, a trailing `//` comment with the whitespace before it, and an inline block comment replaced by one space, or by one line break when it spans lines (any ECMA-262 §12.3 line terminator), per ECMA-262 §12.4) until nothing is left to scan, so stripping twice equals stripping once.",
    authority: AUTHORITY,
    limits:
      "Fixtures cover TypeScript sources; removal never reformats surrounding code beyond the removed range.",
  },
  histories: stripCases,
  label: (plan) => plan.name,
  model: (plan) => ({
    found: plan.found,
    stripped: plan.stripped,
    again: plan.stripped,
    left: [],
  }),
  driver: (plan, observe) => {
    observe(
      "result",
      attempt(() => {
        const stripped = stripCommentedOutCode(plan.source, "fixture.ts");
        return {
          found: scanCommentedOutCode(plan.source, "fixture.ts"),
          stripped,
          again: stripCommentedOutCode(stripped, "fixture.ts"),
          left: scanCommentedOutCode(stripped, "fixture.ts"),
        };
      }),
    );
  },
  check: (_plan, trace, expected) =>
    differs("result", "strip", valueAt(trace, "result"), expected) ?? pass,
  owns: [
    "scripts/hygiene/comment-hygiene.ts#scanCommentedOutCode",
    "scripts/hygiene/comment-hygiene.ts#stripCommentedOutCode",
  ],
});
