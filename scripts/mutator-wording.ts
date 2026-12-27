import { defineIgnorer, type AstNode, type MutatorVisitContext } from "@mizchi/mutator";

/** Text as it is written: a string, or a template with nothing put in it. */
const isText = (node: AstNode | undefined): boolean =>
  (node?.type === "Literal" && typeof node.value === "string") ||
  (node?.type === "TemplateLiteral" && node.expressions.length === 0);

/** Whether `node` is an argument of a call to a member named `method` (`Flag.withDescription`). */
const isGivenTo = (method: string, { parent, key }: MutatorVisitContext): boolean =>
  key === "arguments" &&
  parent?.type === "CallExpression" &&
  parent.callee.type === "MemberExpression" &&
  parent.callee.property.name === method;

/**
 * The wording that is only read by people (#32, decided 2026-12-24): what a flag or a command says
 * of itself, and what a schema's filter says it expected. No test should hold its words, and each
 * mutant of it is run through every test that loads the file. Names, paths, values and conditions
 * are mutated as ever, and so is wording that is put together at run time.
 */
export default defineIgnorer({
  name: "wording",
  shouldIgnore(node, context) {
    if (isText(node) && isGivenTo("withDescription", context)) return "a description";
    if (
      node.type === "ObjectExpression" &&
      isGivenTo("makeFilter", context) &&
      context.parent?.arguments[0] !== node &&
      node.properties.length === 1 &&
      node.properties[0].key?.name === "expected" &&
      isText(node.properties[0].value)
    ) {
      return "what a filter expected";
    }
    return undefined;
  },
});
