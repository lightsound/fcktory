import MagicString from "magic-string";
import { parseSync } from "oxc-parser";

/**
 * A contiguous run of non-protected comments whose body was reparsed as
 * TypeScript and found to be real code: commented-out dead code.
 */
export interface CommentedOutCode {
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly text: string;
}

interface RawComment {
  readonly type: "Line" | "Block";
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

interface CommentBlock {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface AstNode {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly expression?: AstNode;
  readonly body?: AstNode | ReadonlyArray<AstNode>;
  readonly object?: AstNode;
  readonly property?: AstNode;
  readonly callee?: AstNode;
  readonly argument?: AstNode | null;
  readonly declarations?: ReadonlyArray<{ readonly init: AstNode | null }>;
}

const PROTECTED_PATTERNS: ReadonlyArray<RegExp> = [
  /@license\b/,
  /@preserve\b/,
  /\bcopyright\b/i,
  /SPDX-License-Identifier/,
  /@ts-(?:expect-error|ignore|nocheck|check)\b/,
  /\b(?:oxlint|eslint)-(?:disable|enable)/,
  /\b(?:v8|c8|istanbul) ignore\b/,
  /^\/\s*<(?:reference|amd-module|amd-dependency)\b/,
  /[@#]__(?:PURE|NO_SIDE_EFFECTS)__/,
  /@vite-ignore\b/,
  /\b(?:prettier|oxfmt|biome)-ignore\b/,
  /\bfallow-ignore/,
  /\bmutator-/,
  /^\s*#(?:end)?region\b/,
  /@jsx(?:ImportSource|Runtime|Frag)?\b/,
];

const URL_LINE = /^[a-z][a-z\d+.-]*:\/\//i;

/** One ECMA-262 §12.3 line break: CRLF, or a single LF, CR, LS (U+2028) or PS (U+2029). */
const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/;

const LINE_BREAK_ONLY = /^[ \t]*(?:\r\n|[\n\r\u2028\u2029])[ \t]*$/;

const isLineTerminator = (char: string | undefined): boolean =>
  char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029";

/** The offset where the line holding `offset` starts. */
const lineStartOf = (source: string, offset: number): number => {
  let start = offset;
  while (start > 0 && !isLineTerminator(source[start - 1])) start -= 1;
  return start;
};

/** The offset of the line break ending the line holding `offset`, or the source length. */
const lineEndOf = (source: string, offset: number): number => {
  let end = offset;
  while (end < source.length && !isLineTerminator(source[end])) end += 1;
  return end;
};

/** The length of the line break at `offset`: 2 for CRLF, 0 at the end of the source. */
const lineBreakLength = (source: string, offset: number): number =>
  source.startsWith("\r\n", offset) ? 2 : offset < source.length ? 1 : 0;

const DECLARATION_OR_CONTROL = new Set([
  "VariableDeclaration",
  "FunctionDeclaration",
  "ClassDeclaration",
  "TSTypeAliasDeclaration",
  "TSInterfaceDeclaration",
  "TSEnumDeclaration",
  "TSModuleDeclaration",
  "ImportDeclaration",
  "ExportNamedDeclaration",
  "ExportDefaultDeclaration",
  "ExportAllDeclaration",
  "IfStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
  "SwitchStatement",
  "TryStatement",
  "ReturnStatement",
  "ThrowStatement",
  "BlockStatement",
]);

const EFFECTFUL_EXPRESSIONS = new Set([
  "CallExpression",
  "NewExpression",
  "AssignmentExpression",
  "UpdateExpression",
  "AwaitExpression",
  "YieldExpression",
  "TaggedTemplateExpression",
]);

const LOOPS = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
]);

/** Whether a comment is a JSDoc, license, or tool directive that must never be removed. */
export const isProtectedComment = (comment: RawComment): boolean =>
  (comment.type === "Block" && /^[*!]/.test(comment.value)) ||
  PROTECTED_PATTERNS.some((pattern) => pattern.test(comment.value));

/** Strips the leading stars of every line, keeping each original line break. */
const blockBody = (value: string): string =>
  value
    .split(/(\r\n|[\n\r\u2028\u2029])/)
    .map((part, index) => (index % 2 === 0 ? part.replace(/^\s*\* ?/, "") : part))
    .join("");

/** Keywords that read as an English verb when followed by a single bare word. */
const BARE_KEYWORDS = new Set([
  "ReturnStatement",
  "ThrowStatement",
  "AwaitExpression",
  "YieldExpression",
]);

const NON_ASCII = /\P{ASCII}/u;

const sliceOf = (source: string, node: AstNode): string => source.slice(node.start, node.end);

/** The innermost object or callee of a member or call chain: `a` in `a.b?.c()`. */
const rootOf = (node: AstNode): AstNode => {
  const inner = node.object ?? node.callee ?? node.expression;
  return typeof inner?.type === "string" ? rootOf(inner) : node;
};

/**
 * Syntax that parses but is spelled like prose: `new API` without an argument
 * list, `e.g. read()` with a space after the dot, `Cache (optional)` or
 * `fn?. (optional)` with a space before the argument list, and `キャッシュ(任意)`
 * called on a non-ASCII name.
 */
const PROSE_SYNTAX: Readonly<Record<string, (node: AstNode, source: string) => boolean>> = {
  NewExpression: (node, source) => !sliceOf(source, node).endsWith(")"),
  MemberExpression: (node, source) =>
    /\.[ \t]/.test(source.slice(node.object!.end, node.property!.start)),
  CallExpression: (node, source) =>
    !/^(?:\?\.)?[(<]/.test(source.slice(node.callee!.end)) ||
    NON_ASCII.test(sliceOf(source, rootOf(node.callee!))),
};

const isProseSyntax = (node: AstNode, source: string): boolean =>
  PROSE_SYNTAX[node.type]?.(node, source) === true;

const childrenOf = (node: AstNode): ReadonlyArray<AstNode> =>
  Object.values(node)
    .flat()
    .filter((value: { readonly type?: unknown } | null) => typeof value?.type === "string");

const hasProseSyntax = (node: AstNode, source: string): boolean =>
  isProseSyntax(node, source) || childrenOf(node).some((child) => hasProseSyntax(child, source));

/**
 * A statement without a closing `;` that reads as two English words, as a
 * complexity class or as a tagged work note: `let user`, `return early`,
 * `throw error`, `await response`, `yield value`, `O(n)`, `TODO(OWNER)`.
 */
const isBareProse = (subject: AstNode, source: string): boolean => {
  if (subject.type === "VariableDeclaration") {
    return subject.declarations!.every((declarator) => declarator.init === null);
  }
  if (subject.type === "CallExpression")
    return /^[A-Z][A-Z\d_]*$/.test(sliceOf(source, subject.callee!));
  return BARE_KEYWORDS.has(subject.type) && subject.argument?.type === "Identifier";
};

const isUnterminatedProse = (node: AstNode, source: string): boolean =>
  !sliceOf(source, node).endsWith(";") && isBareProse(node.expression ?? node, source);

const isEffectful = (expression: AstNode): boolean =>
  EFFECTFUL_EXPRESSIONS.has(
    expression.type === "ChainExpression" ? expression.expression!.type : expression.type,
  );

const isCodeStatement = (node: AstNode): boolean => {
  if (DECLARATION_OR_CONTROL.has(node.type)) return true;
  if (node.type === "LabeledStatement") return LOOPS.has((node.body as AstNode).type);
  return node.expression !== undefined && isEffectful(node.expression);
};

const allCode = (statements: ReadonlyArray<AstNode>, source: string): boolean => {
  const body = statements.filter((node) => node.type !== "EmptyStatement");
  return (
    body.length > 0 &&
    body.every(
      (node) =>
        isCodeStatement(node) &&
        !isUnterminatedProse(node, source) &&
        !hasProseSyntax(node, source),
    )
  );
};

const parseStatements = (source: string): ReadonlyArray<AstNode> => {
  const result = parseSync("comment.ts", source);
  return result.errors.length > 0 ? [] : (result.program.body as ReadonlyArray<AstNode>);
};

const asModule = (text: string): boolean => allCode(parseStatements(text), text);

/** The wrapper must stay one function: a comment that closes it early is rejected. */
const asFunctionBody = (text: string): boolean => {
  const source = `async function* __comment__() {\n${text}\n}`;
  const statements = parseStatements(source);
  return (
    statements.length === 1 &&
    allCode((statements[0]!.body as AstNode).body as ReadonlyArray<AstNode>, source)
  );
};

/**
 * Second stage: the comment text counts as code only when it parses without a
 * single error, either as a module or as an async generator body (for a bare
 * `return`, `await`, or `yield`), and every statement in it is a declaration, a control
 * statement, or an effectful expression. Prose that happens to parse, such as
 * `Read / Write` or a lone identifier, is rejected by the statement kinds, and
 * prose spelled like code (`e.g. read()`, `new API`, `O(n)`, `return early`)
 * is rejected by how its source is spelled.
 */
export const isCommentedOutCode = (text: string): boolean => {
  const lines = text.split(LINE_BREAK).map((line) => line.trim());
  if (lines.some((line) => URL_LINE.test(line))) return false;
  return asModule(text) || asFunctionBody(text);
};

const groupComments = (source: string, comments: ReadonlyArray<RawComment>) => {
  const blocks: Array<CommentBlock> = [];
  let pending: { start: number; end: number; ownsLine: boolean; lines: Array<string> } | undefined;
  const flush = () => {
    if (pending !== undefined) {
      blocks.push({ start: pending.start, end: pending.end, text: pending.lines.join("\n") });
      pending = undefined;
    }
  };
  for (const comment of comments) {
    if (isProtectedComment(comment)) continue;
    if (comment.type === "Block") {
      flush();
      blocks.push({ start: comment.start, end: comment.end, text: blockBody(comment.value) });
      continue;
    }
    const ownsLine = source.slice(lineStartOf(source, comment.start), comment.start).trim() === "";
    if (
      pending !== undefined &&
      pending.ownsLine &&
      LINE_BREAK_ONLY.test(source.slice(pending.end, comment.start))
    ) {
      pending.end = comment.end;
      pending.lines.push(comment.value);
    } else {
      flush();
      pending = { start: comment.start, end: comment.end, ownsLine, lines: [comment.value] };
    }
  }
  flush();
  return blocks;
};

const lineOf = (source: string, offset: number): number =>
  source.slice(0, offset).split(LINE_BREAK).length;

/**
 * First stage: extract every comment with `oxc-parser`, drop protected ones,
 * and join adjacent `//` comments into one block before the second stage.
 */
export const scanCommentedOutCode = (
  source: string,
  fileName: string,
): ReadonlyArray<CommentedOutCode> =>
  groupComments(source, parseSync(fileName, source).comments as ReadonlyArray<RawComment>)
    .filter((block) => isCommentedOutCode(block.text))
    .map((block) => ({
      start: block.start,
      end: block.end,
      line: lineOf(source, block.start),
      text: block.text,
    }));

/**
 * A comment that owns its line goes with the whole line, and a trailing `//`
 * comment goes with the whitespace before it. An inline block comment is a
 * separator in ECMA-262 §12.4, so it becomes one space, or one line break when
 * it spans lines (any §12.3 line terminator, keeping automatic semicolon
 * insertion as it was).
 */
const removeComment = (output: MagicString, source: string, start: number, end: number) => {
  const lineStart = lineStartOf(source, start);
  const lineEnd = lineEndOf(source, end);
  const ownsLine =
    source.slice(lineStart, start).trim() === "" && source.slice(end, lineEnd).trim() === "";
  if (ownsLine) {
    output.remove(lineStart, lineEnd + lineBreakLength(source, lineEnd));
  } else if (source.startsWith("/*", start)) {
    output.overwrite(start, end, /[\r\n\u2028\u2029]/.test(source.slice(start, end)) ? "\n" : " ");
  } else {
    output.remove(source.slice(0, start).replace(/[ \t]+$/, "").length, end);
  }
};

const stripOnce = (source: string, fileName: string): string => {
  const output = new MagicString(source);
  for (const block of scanCommentedOutCode(source, fileName)) {
    removeComment(output, source, block.start, block.end);
  }
  return output.toString();
};

/**
 * Removes every commented-out code block, repeating until no block remains,
 * so that the result is a fixed point: stripping it again changes nothing.
 */
export const stripCommentedOutCode = (source: string, fileName: string): string => {
  const next = stripOnce(source, fileName);
  return next === source ? source : stripCommentedOutCode(next, fileName);
};
