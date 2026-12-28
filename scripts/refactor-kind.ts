import { matchesGlob } from "node:path/posix";
import { parseSync } from "oxc-parser";

/*
 * Whether a change is a tidying that leaves what the code does as it was, and of which kind
 * (AGENTS.md「動きを変えない整理」): the one who made it is not asked. `move`: every top-level
 * definition is there as before, in whatever file. `split`: definitions were rewritten, and
 * nothing that judges them was: the old and the new are then run side by side. Pure.
 */

/** A file as it was and as it is; undefined where it was not, or is no more. */
export interface Changed {
  readonly path: string;
  readonly before: string | undefined;
  readonly after: string | undefined;
}

interface Verdict {
  readonly kind: "move" | "split" | "neither";
  /** Why it is neither; for a split, what was rewritten. */
  readonly why: ReadonlyArray<string>;
}

interface Node {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly declaration?: Node | null;
  readonly source?: unknown;
}
type Span = readonly [start: number, end: number];

/** What may never change in a tidying: the shapes that are stored. */
const FROZEN = ["src/schema/**"];
const ACCEPTED = "mutator.accepted.json";
const CORE = "mutation-core.json";
/** All that a tidying of src has cause to touch. The settings of the checks are not among it. */
const MAY_CHANGE = ["src/**", "test/**", "docs/**", "*.md", ACCEPTED, CORE];
const isSource = (path: string) => matchesGlob(path, "src/**/*.ts");
const isTest = (path: string) => matchesGlob(path, "test/**/*.ts");

/** Every text and regular expression in `node`, with its quotes: all of it counts, each space too. */
const literalsIn = (node: unknown, found: Array<Span> = []): Array<Span> => {
  if (Array.isArray(node)) for (const one of node) literalsIn(one, found);
  else if (typeof node === "object" && node !== null) {
    const { type, start, end } = node as Partial<Node>;
    if (
      (type === "Literal" || type === "TemplateElement") &&
      start !== undefined &&
      end !== undefined
    )
      found.push([start, end]);
    else for (const value of Object.values(node)) literalsIn(value, found);
  }
  return found;
};

const WORD = /[\w$]/;
/** Whether a space between `left` and `right` says something: two words, or two signs that would join. */
const parts = (left: string, right: string): boolean =>
  (WORD.test(left) && WORD.test(right)) || (left === right && (left === "+" || left === "-"));

/**
 * `source` from `start` to `end` as it reads to the compiler: without comments, layout and the
 * comma before a closing bracket. A text is kept whole; with `paths`, one that names a file is not.
 */
const read = (
  source: string,
  [start, end]: Span,
  comments: ReadonlyArray<Span>,
  literals: ReadonlyArray<Span>,
  paths = false,
): string => {
  const within = (spans: ReadonlyArray<Span>) =>
    spans.filter(([from, to]) => from >= start && to <= end);
  const kept = within(literals).map(([from, to]) => source.slice(from, to));
  // A text is set aside while the layout goes, and a comment is a space as the compiler has it.
  const holes = [
    ...within(literals).map(([from, to], index) => [from, to, `\0${index}\0`] as const),
    ...within(comments).map(([from, to]) => [from, to, " "] as const),
  ].sort((a, b) => a[0] - b[0]);
  let code = "";
  let at = start;
  for (const [from, to, put] of holes) {
    if (from < at) continue;
    code += source.slice(at, from) + put;
    at = to;
  }
  return (code + source.slice(at, end))
    .trim()
    .replace(/(?<=(.))\s+(?=(.))/gs, (_, left: string, right: string) =>
      parts(left, right) ? " " : "",
    )
    .replace(/(?<![,[(]),(?=[)\]}])/g, "")
    .replace(/\0(\d+)\0/g, (_, index: string) => {
      const literal = kept[Number(index)] ?? "";
      return paths && /^["'`](?:\.{1,2}\/|src\/)/.test(literal) ? '"<path>"' : literal;
    });
};

const parsed = (path: string, source: string) => {
  const { program, comments } = parseSync(path, source);
  return {
    body: program.body as unknown as ReadonlyArray<Node>,
    comments: (comments as ReadonlyArray<Node>).map((c): Span => [c.start, c.end]),
    literals: literalsIn(program),
  };
};

/** The top-level definitions of a source as the compiler reads them: no import, no `export` word. */
export const definitionsOf = (path: string, source: string): ReadonlyArray<string> => {
  const { body, comments, literals } = parsed(path, source);
  return body.flatMap((node) => {
    if (node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration") return [];
    if (node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration") {
      // `export { a }` and `export { a } from` only say who may use it.
      if (node.declaration === null || node.declaration === undefined) return [];
      return [read(source, [node.declaration.start, node.declaration.end], comments, literals)];
    }
    return [read(source, [node.start, node.end], comments, literals)];
  });
};

/** A test without its imports, and with any file it names taken as the same one. */
export const judgedBy = (path: string, source: string): string => {
  const { body, comments, literals } = parsed(path, source);
  return body
    .filter((node) => node.type !== "ImportDeclaration")
    .map((node) => read(source, [node.start, node.end], comments, literals, true))
    .join("\n");
};

const counted = (all: ReadonlyArray<string>): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const one of all) counts.set(one, (counts.get(one) ?? 0) + 1);
  return counts;
};
/** Those of `all` that `others` has fewer of, each as often as it lacks. */
const lacking = (
  all: ReadonlyArray<string>,
  others: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const left = counted(others);
  return all.filter((one) => {
    const n = left.get(one) ?? 0;
    left.set(one, n - 1);
    return n <= 0;
  });
};

const marks = (source: string | undefined): ReadonlyArray<string> =>
  (source ?? "").split("\n").flatMap((line) => (line.includes("mutator-") ? [line.trim()] : []));
const reasons = (accepted: string | undefined): ReadonlyArray<string> =>
  accepted === undefined
    ? []
    : Object.values(JSON.parse(accepted) as Record<string, { readonly reason: string }>).map(
        (entry) => entry.reason,
      );
const coreOf = (lists: string | undefined): ReadonlyArray<string> =>
  lists === undefined ? [] : (JSON.parse(lists) as { readonly core: ReadonlyArray<string> }).core;
const shown = (text: string) => (text.length > 60 ? `${text.slice(0, 60)}…` : text);

/**
 * What kind of tidying `changes` are, by what is in them alone. `core` is the safety core as
 * mutation-core.json has it now: the core may gain, and what was in it stays in it.
 */
export const judge = (changes: ReadonlyArray<Changed>, core: ReadonlyArray<string>): Verdict => {
  const why: Array<string> = [];
  const lists = changes.find(({ path }) => path === CORE);
  const coreBefore = lists === undefined ? core : coreOf(lists.before);
  const inCore = (path: string, globs: ReadonlyArray<string>) =>
    globs.some((glob) => matchesGlob(path, glob));

  for (const { path, before, after } of changes) {
    const among = (globs: ReadonlyArray<string>) => globs.some((glob) => matchesGlob(path, glob));
    if (among(FROZEN) || !among(MAY_CHANGE)) why.push(`${path} is changed`);
    if (isTest(path) && before !== undefined) {
      if (after === undefined) why.push(`${path}: a test is removed`);
      else if (judgedBy(path, before) !== judgedBy(path, after))
        why.push(`${path}: a test is changed in more than what it imports`);
    } else if (among(["test/**"]) && before !== undefined)
      why.push(`${path}: what a test reads is changed`);
    if (path === ACCEPTED && lacking(reasons(after), reasons(before)).length > 0)
      why.push(`${ACCEPTED}: a surviving mutant is accepted that was not before`);
  }

  // A file of src that is not TypeScript is not read: it may go elsewhere whole, and no more.
  const others = changes.filter(({ path }) => matchesGlob(path, "src/**") && !isSource(path));
  for (const { path, before, after } of others) {
    const same = (end: "before" | "after", text: string) => others.some((o) => o[end] === text);
    if (
      (after !== undefined && !same("before", after)) ||
      (before !== undefined && !same("after", before))
    )
      why.push(`${path}: changed, and not TypeScript`);
  }

  const sources = changes.filter(({ path }) => isSource(path));
  const gone = new Set(sources.filter(({ after }) => after === undefined).map(({ path }) => path));
  for (const entry of coreBefore)
    if (!core.includes(entry) && !gone.has(entry)) why.push(`${CORE}: ${entry} leaves the core`);
  const shut = lacking(
    sources.flatMap(({ after }) => marks(after)),
    sources.flatMap(({ before }) => marks(before)),
  );
  if (shut.length > 0) why.push(`shut out of mutation, and was not: ${shown(shut[0] ?? "")}`);
  const all = (end: "before" | "after", globs?: ReadonlyArray<string>) =>
    sources.flatMap((changed) => {
      const source = changed[end];
      const counts = globs === undefined || inCore(changed.path, globs);
      return source === undefined || !counts ? [] : definitionsOf(changed.path, source);
    });
  const [was, is] = [all("before"), all("after")];
  const kept = new Set(is);
  const left = lacking(all("before", coreBefore), all("after", core)).filter((d) => kept.has(d));
  for (const definition of left) why.push(`leaves the core: ${shown(definition)}`);
  // What is cut out of a definition of the core is the core's too, wherever it is put.
  const anew = lacking(is, was);
  if (lacking(all("before", coreBefore), is).length > 0)
    for (const definition of lacking(anew, lacking(all("after", core), was)))
      why.push(`written anew outside the core, with one of the core: ${shown(definition)}`);
  if (why.length > 0) return { kind: "neither", why };

  const rewritten = [
    ...lacking(was, is).map((definition) => `- ${shown(definition)}`),
    ...anew.map((definition) => `+ ${shown(definition)}`),
  ];
  return rewritten.length === 0 ? { kind: "move", why: [] } : { kind: "split", why: rewritten };
};
