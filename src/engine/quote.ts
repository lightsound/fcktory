import type { QuotedLines } from "../ir/findings.ts";

/** Lines of a file, from 1, both ends included. */
export interface Span {
  readonly from: number;
  readonly to: number;
}

/** A text as quotes are looked for in it: no indents, and one way to write each letter. */
const plain = (text: string): string =>
  text
    .normalize("NFC")
    .split("\n")
    .map((line) => line.trim())
    .join("\n");

/** What a review quoted, without the empty lines around it. */
const trimmed = (quote: string): string => plain(quote).replace(/^\n+|\n+$/g, "");

/** A line break written out as letters (a `\` and an `n`), with the tabs after it written so too. */
const SPELLED = /(?:\\r)?\\n(?:\\t)*/g;
/** A quote with such breaks made real; as it is, if it has a real one or none of these. */
const unspelled = (quote: string): string =>
  quote.includes("\n") || quote.search(SPELLED) < 0
    ? quote
    : trimmed(quote.replace(/^(?:\\t)+/, "").replace(SPELLED, "\n"));

/** Finds the first line of a quote at each place it is written, from line `from` to `to`: two at most. */
type Finder = (from: number, to: number) => ReadonlyArray<number>;

/** A quote as looked for in one file, and where it is in the whole of it. */
interface Sought {
  readonly find: Finder;
  readonly everywhere: ReadonlyArray<number>;
}

/** Looks for quotes in one file, made plain once; one may be asked for again. */
const seekerOf = (raw: string): ((quote: string) => Sought) => {
  const text = plain(raw);
  const lines = text.split("\n");
  const starts: Array<number> = [];
  const ids = new Map<string, number>();
  let at = 0;
  const numbered = lines.map((line) => {
    starts.push(at);
    at += line.length + 1;
    if (!ids.has(line)) ids.set(line, ids.size);
    return ids.get(line)!;
  });
  const lineOf = (offset: number): number => {
    let [low, high] = [0, starts.length];
    while (high - low > 1) {
      const middle = (low + high) >>> 1;
      if (starts[middle]! <= offset) low = middle;
      else high = middle;
    }
    return low + 1;
  };

  /** Two lines or less are looked for as text, so that twice on one line is twice. */
  const asText =
    (quote: string): Finder =>
    (from, to) => {
      const found: Array<number> = [];
      const end = starts[to] ?? Number.POSITIVE_INFINITY;
      let next = text.indexOf(quote, starts[from - 1] ?? text.length);
      while (next >= 0 && next < end && found.length < 2) {
        found.push(lineOf(next));
        next = text.indexOf(quote, next + 1);
      }
      return found;
    };

  /**
   * In more, all but the first and the last are whole lines: they are looked for by number
   * (Knuth, Morris and Pratt), for a text search of a file of like lines takes minutes.
   */
  const asLines = (quoted: ReadonlyArray<string>): Finder => {
    const [first, last] = [quoted[0]!, quoted.at(-1)!];
    const whole = quoted.slice(1, -1).map((line) => ids.get(line));
    const back = [0];
    for (let i = 1, k = 0; i < whole.length; i += 1) {
      while (k > 0 && whole[i] !== whole[k]) k = back[k - 1]!;
      if (whole[i] === whole[k]) k += 1;
      back.push(k);
    }
    return (from, to) => {
      const found: Array<number> = [];
      const end = Math.min(numbered.length - 1, to + whole.length);
      for (let i = from, k = 0; i < end && found.length < 2; i += 1) {
        while (k > 0 && numbered[i] !== whole[k]) k = back[k - 1]!;
        if (numbered[i] === whole[k]) k += 1;
        const begin = i - whole.length;
        if (k === whole.length && lines[begin]!.endsWith(first) && lines[i + 1]!.startsWith(last))
          found.push(begin + 1);
      }
      return found;
    };
  };

  const known = new Map<string, Sought>();
  return (quote) => {
    const before = known.get(quote);
    if (before !== undefined) return before;
    const quoted = quote.split("\n");
    const find = quoted.length > 2 ? asLines(quoted) : asText(quote);
    const sought = { find, everywhere: find(1, lines.length) };
    known.set(quote, sought);
    return sought;
  };
};

/**
 * Says of what a review quoted from `raw`, a file's text, which lines it is written on, for a
 * model counts lines worse than it copies them. Those it named only choose among several places,
 * and must leave one: undefined, if they do not; twice on one line is two places. The quote may
 * begin and end inside a line. One that is nowhere as it is may have its breaks written out as
 * letters, and is looked for with real ones: only then, for a source may hold those letters.
 */
export const placesIn = (raw: string): ((quoted: QuotedLines) => Span | undefined) => {
  const seek = seekerOf(raw);
  return (lines) => {
    const asked = trimmed(lines.quote);
    const quote = seek(asked).everywhere.length > 0 ? asked : unspelled(asked);
    if (quote === "") return undefined;
    const more = quote.split("\n").length - 1;
    const { find, everywhere } = seek(quote);
    // It touches the lines named if it begins on one, or so near above that it reaches them.
    const [from, other] =
      everywhere.length > 1 ? find(Math.max(1, lines.from - more), lines.to) : everywhere;
    return from === undefined || other !== undefined ? undefined : { from, to: from + more };
  };
};
