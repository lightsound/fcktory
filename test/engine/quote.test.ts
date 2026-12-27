import { describe, expect, it } from "@effect/vitest";
import fc from "fast-check";
import { placesIn } from "../../src/engine/quote.ts";

/* Where a quote is written in a file (docs/design/m4-council-replay.md §3), against the plain way. */

/** Each line on which the quote begins, once for each time it does, by trying every character. */
const begins = (file: string, quote: string): ReadonlyArray<number> => {
  const text = file.split("\n").map((l) => l.trim());
  const joined = text.join("\n");
  return Array.from(joined, (_, at) => at)
    .filter((at) => joined.startsWith(quote, at))
    .map((at) => joined.slice(0, at).split("\n").length);
};
const slowly = (file: string, from: number, to: number, said: string) => {
  const quote = said
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
  if (quote === "") return undefined;
  const more = quote.split("\n").length - 1;
  const all = begins(file, quote);
  const chosen = all.length === 1 ? all : all.filter((l) => from <= l + more && l <= to);
  return chosen.length === 1 ? { from: chosen[0], to: chosen[0]! + more } : undefined;
};

it("is where trying every character finds it", () => {
  const text = (maxLength: number) =>
    fc
      .array(fc.constantFrom("a", "a", "b", "ab", "aa", "", " a"), { maxLength })
      .map((all) => all.join("\n"));
  const line = fc.integer({ min: 1, max: 14 });
  let placed = 0;
  fc.assert(
    fc.property(
      text(14),
      fc.array(fc.tuple(text(6), line, line), { maxLength: 4 }),
      (file, all) => {
        const place = placesIn(file);
        for (const [quote, from, to] of all) {
          const found = place({ from, to, quote });
          if (found !== undefined && found.to > found.from + 1) placed += 1;
          expect(found).toEqual(slowly(file, from, to, quote));
        }
      },
    ),
    { seed: 20261223, numRuns: 4000 },
  );
  expect(placed).toBeGreaterThan(100);
});

it("is found behind like lines that only seemed to begin it", () => {
  const place = placesIn("x\na\na\na\na\nb\ny");
  expect(place({ from: 1, to: 1, quote: "a\na\na\na\nb\ny" })).toEqual({ from: 2, to: 7 });
});

it("takes no minutes over a file of like lines", () => {
  // Few long quotes rather than many short: a search of the text goes by lines times lines, and
  // is slower several hundredfold. So this is in time even with every step of it counted.
  const like = (n: number) => "}\n".repeat(n);
  const place = placesIn(like(100_000));
  const start = process.threadCpuUsage();
  for (let i = 0; i < 3; i += 1) {
    const quote = `${like(1000 + i)}x\n${like(49_000)}`;
    expect(place({ from: 1, to: 1, quote })).toBeUndefined();
  }
  const { user, system } = process.threadCpuUsage(start);
  expect((user + system) / 1000).toBeLessThan(2500);
});

describe("a quote whose line breaks are written out as letters", () => {
  const SAVE = [
    "/** Keeps it. */",
    "exports.save = (f, c) => {",
    "  rm(f);",
    "  put(f, c);",
    "};",
    "",
  ].join("\n");
  const spot = (file: string, quote: string, from = 1, to = from) =>
    placesIn(file)({ from, to, quote });

  it.each([
    ["three lines and more", String.raw`exports.save = (f, c) => {\n  rm(f);\n  put(f, c);\n};`],
    [
      "one after the other end too",
      String.raw`\nexports.save = (f, c) => {\n  rm(f);\n  put(f, c);\n};\n`,
    ],
    [
      "as Windows ends a line",
      String.raw`exports.save = (f, c) => {\r\n  rm(f);\r\n  put(f, c);\r\n};`,
    ],
    [
      "before tabs written so too",
      String.raw`\t\texports.save = (f, c) => {\n\t\trm(f);\n\tput(f, c);\n\t};`,
    ],
  ])("is found: %s", (_, quote) => {
    expect(spot(SAVE, quote)).toEqual({ from: 2, to: 5 });
  });

  it("is found where it is two lines, begun and ended inside them", () => {
    expect(spot(SAVE, String.raw`c) => {\n  rm(`)).toEqual({ from: 2, to: 3 });
  });

  it("is still the source's own letters, where the source has them", () => {
    const file = ["a", "b", String.raw`x = s.split("\n");`, String.raw`y = "a\nb";`].join("\n");
    expect(spot(file, String.raw`x = s.split("\n");`)).toEqual({ from: 3, to: 3 });
    // Lines 1 and 2 read so with a break; line 4 has it as it is written.
    expect(spot(file, String.raw`a\nb`)).toEqual({ from: 4, to: 4 });
  });

  it("stays without a place, where the source has its letters twice", () => {
    const file = ["a", "b", String.raw`"a\nb"`, String.raw`"a\nb"`].join("\n");
    expect(spot(file, String.raw`a\nb`)).toBeUndefined();
  });

  it("goes by the lines named, where it is in two places with its breaks", () => {
    const file = "a\nb\nq\nr\na\nb";
    expect(spot(file, String.raw`a\nb`, 3, 4)).toBeUndefined();
    expect(spot(file, String.raw`a\nb`, 1, 6)).toBeUndefined();
    expect(spot(file, String.raw`a\nb`, 5, 6)).toEqual({ from: 5, to: 6 });
  });

  it("is left as it is, where it has a real break as well", () => {
    expect(spot("a\nb\nc", `a\nb${String.raw`\n`}c`)).toBeUndefined();
    const file = [String.raw`s.split("\n");`, "z", ""].join("\n");
    expect(spot(file, `${String.raw`s.split("\n");`}\nz`)).toEqual({ from: 1, to: 2 });
  });

  it("keeps a tab written out inside a line, which is the source's own", () => {
    const file = [String.raw`x = "a\tb";`, "y"].join("\n");
    expect(spot(file, String.raw`x = "a\tb";\ny`)).toEqual({ from: 1, to: 2 });
  });

  it("has no place, where it is of nothing else, or of other words", () => {
    expect(spot(SAVE, String.raw`\n\n`)).toBeUndefined();
    expect(spot("", String.raw`\n`)).toBeUndefined();
    expect(spot(SAVE, String.raw`exports.save = (f) => {\n  rm(f);`)).toBeUndefined();
    // No break is written out here: a tab alone is not taken away.
    expect(spot(SAVE, String.raw`\trm(f);`)).toBeUndefined();
  });
});
