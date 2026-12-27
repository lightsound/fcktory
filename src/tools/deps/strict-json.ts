/*
 * The one reading of package.json and bun.lock (docs/design/deps-store.md §12-8). Bun reads
 * them with a parser of its own; what two parsers could read differently (a name given twice, a
 * comment) is refused here, so that what was judged is what is installed.
 */

/** Far deeper than any manifest. */
const MAX_DEPTH = 64;

const SPACE = /[ \t\n\r]*/y;
/** A string or a number, letter for letter as JSON has them; JSON.parse gives its value. */
const SCALAR =
  /"(?:[ !#-[\]-\uffff]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;

class Unreadable extends Error {}

/**
 * The value of a JSON text, or why it is none. With `trailingCommas`, one comma may stand before
 * a closing bracket, as in a bun.lock.
 */
export const readStrictJson = (
  text: string,
  options: { readonly trailingCommas?: boolean } = {},
): { readonly value: unknown } | { readonly why: string } => {
  let at = 0;
  const refuse = (): never => {
    throw new Unreadable(`not JSON at character ${at}`);
  };
  const skip = () => {
    SPACE.lastIndex = at;
    at += SPACE.exec(text)![0].length;
  };
  const takes = (char: string) => {
    if (text[at] !== char) return false;
    at += 1;
    skip();
    return true;
  };
  const scalar = (): unknown => {
    SCALAR.lastIndex = at;
    const found = SCALAR.exec(text)?.[0] ?? refuse();
    at += found.length;
    skip();
    return JSON.parse(found);
  };
  /** The items up to `close`, each read by `item`. */
  const items = (close: string, item: () => void) => {
    if (takes(close)) return;
    for (;;) {
      item();
      if (takes(close)) return;
      if (!takes(",")) refuse();
      if (options.trailingCommas === true && takes(close)) return;
    }
  };
  const read = (depth: number): unknown => {
    if (depth > MAX_DEPTH) throw new Unreadable(`nested more than ${MAX_DEPTH} deep`);
    if (takes("[")) {
      const list: Array<unknown> = [];
      items("]", () => list.push(read(depth + 1)));
      return list;
    }
    if (takes("{")) {
      const entries = new Map<string, unknown>();
      items("}", () => {
        if (text[at] !== '"') refuse();
        const name = scalar() as string;
        if (entries.has(name)) {
          throw new Unreadable(`the name ${JSON.stringify(name)} is given twice`);
        }
        if (!takes(":")) refuse();
        entries.set(name, read(depth + 1));
      });
      return Object.fromEntries(entries);
    }
    return scalar();
  };
  try {
    skip();
    const value = read(1);
    if (at < text.length) refuse();
    return { value };
  } catch (error) {
    if (error instanceof Unreadable) return { why: error.message };
    throw error;
  }
};

export type Table = Readonly<Record<string, unknown>>;

export const isTable = (value: unknown): value is Table =>
  typeof value === "object" && value !== null && !Array.isArray(value);
