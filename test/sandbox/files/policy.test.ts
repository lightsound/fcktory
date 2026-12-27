import { describe, expect, it } from "vitest";
import {
  comparePaths,
  cutLines,
  FILE_TOOLS,
  fileToolsOf,
  lineMatches,
  MAX_ARGS,
  MAX_FILE,
  parseCall,
  pathSegments,
  replaceText,
  REPLY_BYTES,
  samePlace,
  shownName,
  textOf,
  visitOf,
} from "../../../src/sandbox/files/policy.ts";

describe("pathSegments", () => {
  it.each([
    [".", []],
    ["", []],
    ["a", ["a"]],
    ["a/b.ts", ["a", "b.ts"]],
    ["./a//b/", ["a", "b"]],
    ["..a/b..", ["..a", "b.."]],
  ])("takes %j inside the work tree", (path, segments) => {
    expect(pathSegments(path)).toEqual(segments);
  });

  it.each(["/", "/etc/passwd", "..", "a/../b", "a/..", "../x", "./..", "a\0b"])(
    "refuses %j",
    (path) => {
      expect(pathSegments(path)).toBeUndefined();
    },
  );
});

describe("FILE_TOOLS", () => {
  it("is what the model and codex are told", () => {
    const path = { type: "string", description: "Relative to the top of the work tree" };
    const after = {
      type: "string",
      description: "Go on after this path (from a reply that was cut)",
    };
    const annotations = { readOnlyHint: true };
    expect(FILE_TOOLS).toStrictEqual([
      {
        name: "fs_read",
        description: "Reads a text file of the work tree.",
        inputSchema: {
          type: "object",
          properties: {
            path,
            line: { type: "integer", minimum: 1, description: "First line to read (default 1)" },
            column: {
              type: "integer",
              minimum: 1,
              description: "First character of that line (default 1)",
            },
            lines: {
              type: "integer",
              minimum: 1,
              description: "How many lines at most (default: as many as fit)",
            },
          },
          required: ["path"],
          additionalProperties: false,
        },
        annotations,
      },
      {
        name: "fs_list",
        description: "Lists a directory of the work tree; directories end with a slash.",
        inputSchema: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Relative to the top of the work tree (default: the top)",
            },
            depth: {
              type: "integer",
              minimum: 1,
              maximum: 16,
              description: "How many levels to list (default 1)",
            },
            after,
          },
          required: [],
          additionalProperties: false,
        },
        annotations,
      },
      {
        name: "fs_search",
        description:
          "Finds the lines that contain a string (not a pattern) in the text files under a path.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", minLength: 1, maxLength: 1000 },
            path: {
              type: "string",
              description: "A file or directory (default: the whole work tree)",
            },
            ignoreCase: { type: "boolean" },
            after,
          },
          required: ["query"],
          additionalProperties: false,
        },
        annotations,
      },
    ]);
  });
});

describe("parseCall", () => {
  it("fills the defaults", () => {
    expect(parseCall("fs_read", { path: "a" })).toEqual({
      tool: "fs_read",
      segments: ["a"],
      line: 1,
      column: 1,
      lines: Infinity,
    });
    expect(parseCall("fs_list", {})).toEqual({ tool: "fs_list", segments: [], depth: 1 });
    expect(parseCall("fs_list", undefined)).toEqual({ tool: "fs_list", segments: [], depth: 1 });
    expect(parseCall("fs_search", { query: "x" })).toEqual({
      tool: "fs_search",
      segments: [],
      query: "x",
      ignoreCase: false,
    });
  });

  it("takes every argument", () => {
    expect(parseCall("fs_read", { path: "a/b", line: 3, column: 9, lines: 2 })).toEqual({
      tool: "fs_read",
      segments: ["a", "b"],
      line: 3,
      column: 9,
      lines: 2,
    });
    expect(parseCall("fs_list", { path: "a", depth: 16, after: "a/b" })).toEqual({
      tool: "fs_list",
      segments: ["a"],
      depth: 16,
      after: ["a", "b"],
    });
    expect(
      parseCall("fs_search", { path: "a", query: "Q", ignoreCase: true, after: "a/b" }),
    ).toEqual({
      tool: "fs_search",
      segments: ["a"],
      query: "Q",
      ignoreCase: true,
      after: ["a", "b"],
    });
  });

  it.each([
    ["fs_read", {}, "path must be"],
    ["fs_read", { path: 1 }, "path must be"],
    ["fs_read", { path: "/etc/passwd" }, "path must be"],
    ["fs_read", { path: "a", line: 0 }, "line must be"],
    ["fs_read", { path: "a", line: 1.5 }, "line must be"],
    ["fs_read", { path: "a", column: "1" }, "column must be"],
    ["fs_read", { path: "a", lines: 0 }, "lines must be"],
    ["fs_read", { path: "a", mode: "w" }, "unknown argument"],
    ["fs_read", [], "arguments must be"],
    ["fs_read", null, "arguments must be"],
    ["fs_list", { path: "../x" }, "path must be"],
    ["fs_list", { depth: 0 }, "depth must be"],
    ["fs_list", { depth: 17 }, "depth must be"],
    ["fs_list", { after: "/x" }, "after must be"],
    ["fs_search", {}, "query must be"],
    ["fs_search", { query: "" }, "query must be"],
    ["fs_search", { query: "a\nb" }, "query must be"],
    ["fs_search", { query: "a\rb" }, "query must be"],
    ["fs_search", { query: "x".repeat(1001) }, "query must be"],
    ["fs_search", { query: "x", ignoreCase: 1 }, "ignoreCase must be"],
    ["fs_search", { query: "x", after: 3 }, "after must be"],
    ["fs_read", { path: "a\ud800" }, "path must be a string without half a character"],
    ["fs_list", { path: "\udc00/a" }, "path must be a string without half a character"],
    ["fs_list", { after: "a\ud800" }, "after must be a string without half a character"],
    ["fs_search", { query: "x", path: "\ud800" }, "path must be a string without half a"],
    ["fs_search", { query: "x", after: "\udc00" }, "after must be a string without half a"],
  ])("refuses %s %j", (tool, args, problem) => {
    expect(parseCall(tool, args)).toEqual({ problem: expect.stringContaining(problem) });
  });

  it("says all that is wrong, and what is allowed", () => {
    expect(parseCall("fs_list", { depth: 17, after: "/x" })).toEqual({
      problem:
        "after must be a path inside the work tree, relative to its top, without ..; " +
        "depth must be a whole number from 1 to 16",
    });
    expect(parseCall("fs_read", { path: "a", line: 0 })).toEqual({
      problem: "line must be a whole number from 1",
    });
    expect(parseCall("fs_list", 5)).toEqual({ problem: "arguments must be an object" });
    expect(parseCall("fs_list", { ["k".repeat(81)]: 1 })).toEqual({
      problem: `unknown argument "${"k".repeat(80)}"`,
    });
  });

  it("takes a query of exactly the longest length", () => {
    const query = "x".repeat(1000);
    expect(parseCall("fs_search", { query })).toMatchObject({ query });
  });

  it("knows its own tools alone", () => {
    expect(parseCall("submit_done", {})).toBeUndefined();
    expect(parseCall("toString", {})).toBeUndefined();
    expect(FILE_TOOLS.map(({ name }) => name)).toEqual(["fs_read", "fs_list", "fs_search"]);
    // What the schema declares is what the parser takes.
    for (const tool of FILE_TOOLS) {
      expect(tool.annotations).toEqual({ readOnlyHint: true });
      expect(tool.inputSchema.additionalProperties).toBe(false);
      for (const key of Object.keys(tool.inputSchema.properties))
        expect(JSON.stringify(parseCall(tool.name, { [key]: {} }))).not.toContain("unknown");
    }
  });
});

describe("the order of a walk", () => {
  it("compares name by name, a directory before what is in it", () => {
    expect(comparePaths(["a"], ["a"])).toBe(0);
    expect(comparePaths(["a"], ["a", "b"])).toBeLessThan(0);
    expect(comparePaths(["a", "b"], ["a"])).toBeGreaterThan(0);
    // "a-b" sorts before "a/b" as text, but after everything in "a" here.
    expect(comparePaths(["a", "z"], ["a-b"])).toBeLessThan(0);
    expect(comparePaths(["b"], ["a", "z"])).toBeGreaterThan(0);
  });

  it("goes on after a path: what came before is skipped, its own directories are entered", () => {
    expect(visitOf(["a"], undefined)).toBe("visit");
    expect(visitOf(["c"], ["b", "x"])).toBe("visit");
    expect(visitOf(["b", "y"], ["b", "x"])).toBe("visit");
    expect(visitOf(["a"], ["b", "x"])).toBe("skip");
    expect(visitOf(["b", "w"], ["b", "x"])).toBe("skip");
    expect(visitOf(["b"], ["b", "x"])).toBe("enter");
    expect(visitOf(["b", "x"], ["b", "x"])).toBe("enter");
  });
});

describe("samePlace", () => {
  it("takes the same inode on the same device alone", () => {
    const seen = { dev: 1n, ino: 2n };
    expect(samePlace(seen, { dev: 1n, ino: 2n })).toBe(true);
    expect(samePlace(seen, { dev: 1n, ino: 3n })).toBe(false);
    // Another file system mounted there: its inodes have the same numbers.
    expect(samePlace(seen, { dev: 9n, ino: 2n })).toBe(false);
  });
});

describe("textOf", () => {
  it("is the text of UTF-8, and undefined for anything else", () => {
    expect(textOf(Buffer.from("日本\n"))).toBe("日本\n");
    expect(textOf(Buffer.from(""))).toBe("");
    // A byte order mark stays, or the columns of the first line would be off by one.
    expect(textOf(Buffer.from([0xef, 0xbb, 0xbf, 0x61]))).toBe("\ufeffa");
    expect(textOf(Buffer.from("a\0b"))).toBeUndefined();
    expect(textOf(Buffer.from([0x61, 0xff]))).toBeUndefined();
  });
});

describe("shownName", () => {
  it("shows a plain name as it is, and one that could forge a line quoted", () => {
    expect(shownName("src/日本 a.ts")).toBe("src/日本 a.ts");
    expect(shownName("a\nb")).toBe('"a\\nb"');
    expect(shownName("a\u2028b\u202ec\u2029")).toBe('"a\\u{2028}b\\u{202e}c\\u{2029}"');
    expect(shownName("a\u2028b")).not.toContain("\u2028");
    // As a match, a link, an entry's size or a note would read.
    for (const name of ["12: needle", "3:9: …x", "a -> b", "a ->", "a (2 bytes)"])
      expect(shownName(name)).toBe(JSON.stringify(name));
    expect(shownName("app/(group)/a:b->c.ts")).toBe("app/(group)/a:b->c.ts");
    expect(shownName('"a"')).toBe('"\\"a\\""');
  });
});

describe("cutLines", () => {
  const all = { line: 1, column: 1, lines: Infinity };

  it("gives a whole small file, its last newline no line of its own", () => {
    expect(cutLines("a\nb\n", all)).toEqual({ text: "a\nb\n", last: 2, total: 2 });
    expect(cutLines("a\nb", all)).toEqual({ text: "a\nb", last: 2, total: 2 });
    expect(cutLines("", all)).toEqual({ text: "", last: 0, total: 0 });
    expect(cutLines("\n", all)).toEqual({ text: "\n", last: 1, total: 1 });
  });

  it("gives the lines asked for, and where to go on", () => {
    expect(cutLines("a\nb\nc\n", { line: 2, column: 1, lines: 1 })).toEqual({
      text: "b\n",
      last: 2,
      total: 3,
      next: { line: 3, column: 1 },
    });
    expect(cutLines("a\nb\nc\n", { line: 3, column: 1, lines: 1 })).toEqual({
      text: "c\n",
      last: 3,
      total: 3,
    });
    expect(cutLines("abc\nd\n", { line: 1, column: 3, lines: 1 }).text).toBe("c\n");
    expect(cutLines("a\n", { line: 9, column: 1, lines: 1 })).toEqual({
      text: "",
      last: 8,
      total: 1,
    });
  });

  it("stops at a line's end within the budget", () => {
    const line = `${"x".repeat(999)}\n`;
    const cut = cutLines(line.repeat(100), all);
    expect(Buffer.byteLength(cut.text)).toBeLessThanOrEqual(REPLY_BYTES);
    expect(cut.text).toBe(line.repeat(32));
    expect(cut).toMatchObject({ last: 32, total: 100, next: { line: 33, column: 1 } });
  });

  it("walks through a line longer than the budget, no character halved or lost", () => {
    const long = "日😀".repeat(12_000);
    let at: { line: number; column: number } | undefined = { line: 1, column: 1 };
    let text = "";
    let calls = 0;
    while (at !== undefined && calls < 20) {
      const cut: ReturnType<typeof cutLines> = cutLines(`${long}\nend\n`, { ...at, lines: 2 });
      expect(Buffer.byteLength(cut.text)).toBeLessThanOrEqual(REPLY_BYTES);
      expect(cut.text.isWellFormed()).toBe(true);
      text += cut.text;
      at = cut.next;
      calls += 1;
    }
    expect(text).toBe(`${long}\nend\n`);
  });

  it("takes a line of exactly the budget whole", () => {
    const line = `${"x".repeat(REPLY_BYTES - 1)}\n`;
    expect(cutLines(line, all)).toEqual({ text: line, last: 1, total: 1 });
    expect(cutLines(`x${line}`, all).next).toEqual({ line: 1, column: REPLY_BYTES + 1 });
  });
});

describe("lineMatches", () => {
  it("finds the string itself, never a pattern", () => {
    expect(lineMatches("a.c\nabc\nxa.cx\n", "a.c", false, 9)).toEqual({
      shown: ["1: a.c", "3: xa.cx"],
    });
    expect(lineMatches("(a+)+$", "(a+)+$", false, 9).shown).toEqual(["1: (a+)+$"]);
  });

  it("ignores case when asked", () => {
    expect(lineMatches("Foo\nfoo\r\n", "FOO", true, 9).shown).toEqual(["1: Foo", "2: foo"]);
    expect(lineMatches("Foo", "foo", false, 9).shown).toEqual([]);
  });

  it("shows the match where lower case is longer than the text (İ)", () => {
    const [line] = lineMatches(`${"\u0130".repeat(300)}Needle`, "nEEDLE", true, 9).shown;
    expect(line).toBe(`1:251: …${"\u0130".repeat(50)}Needle`);
    expect(lineMatches("a.c\nabc", "A.C", true, 9).shown).toEqual(["1: a.c"]);
  });

  it("lets no line of a file pass for several: only a tab stays as it is", () => {
    expect(lineMatches("needle\rsrc/real.ts\r12: forged\tx\r\n", "needle", false, 9).shown).toEqual(
      ["1: needle\\u{d}src/real.ts\\u{d}12: forged\tx"],
    );
    expect(lineMatches("a\u2028b\u2029c\u0085d\u001be", "a", false, 9).shown).toEqual([
      "1: a\\u{2028}b\\u{2029}c\\u{85}d\\u{1b}e",
    ]);
    const [long] = lineMatches(`${"x".repeat(300)}needle\r12: y`, "needle", false, 9).shown;
    expect(long).toContain("needle\\u{d}12: y");
    // The text itself is read as it is.
    expect(cutLines("a\rb\n", { line: 1, column: 1, lines: 1 }).text).toBe("a\rb\n");
  });

  it("stops at the most of one file and says there is more", () => {
    expect(lineMatches("a\na\na", "a", false, 2)).toEqual({ shown: ["1: a", "2: a"], more: 3 });
    expect(lineMatches("a\na", "a", false, 2)).toEqual({ shown: ["1: a", "2: a"] });
  });

  it("shows a line of up to 200 characters whole, wherever the match is", () => {
    const line = `${"x".repeat(194)}needle`;
    expect(lineMatches(line, "needle", false, 9).shown).toEqual([`1: ${line}`]);
    // One more, and it is cut around the match.
    expect(lineMatches(`x${line}`, "needle", false, 9).shown).toEqual([
      `1:146: …${"x".repeat(50)}needle`,
    ]);
  });

  it("marks a long line as cut only where it is", () => {
    const shown = (before: number, after: number) =>
      lineMatches(`${"x".repeat(before)}needle${"y".repeat(after)}`, "needle", false, 9).shown;
    expect(shown(0, 300)).toEqual([`1: needle${"y".repeat(194)}…`]);
    expect(shown(100, 144)).toEqual([`1:51: …${"x".repeat(50)}needle${"y".repeat(144)}`]);
    expect(shown(100, 145)).toEqual([`1:51: …${"x".repeat(50)}needle${"y".repeat(144)}…`]);
  });

  it("shows the part of a long line that matches, with its column", () => {
    const [line] = lineMatches(
      `${"x".repeat(5000)}needle${"y".repeat(5000)}`,
      "needle",
      false,
      9,
    ).shown;
    expect(line).toContain("needle");
    expect(line).toMatch(/^1:4\d\d\d: …x+needley+…$/);
    expect(line!.length).toBeLessThan(260);
  });
});

describe("the tools that write", () => {
  it("are what the model and codex are told, after those that read", () => {
    const path = { type: "string", description: "Relative to the top of the work tree" };
    const annotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
    expect(fileToolsOf(false)).toStrictEqual(FILE_TOOLS);
    expect(fileToolsOf(true).slice(0, FILE_TOOLS.length)).toStrictEqual(FILE_TOOLS);
    expect(fileToolsOf(true).slice(FILE_TOOLS.length)).toStrictEqual([
      {
        name: "fs_write",
        description:
          "Writes a whole text file: a new one, or in place of what the file held. Directories that are not there are made. One call takes at most 1048576 characters of JSON.",
        inputSchema: {
          type: "object",
          properties: { path, content: { type: "string", description: "All the file is to hold" } },
          required: ["path", "content"],
          additionalProperties: false,
        },
        annotations,
      },
      {
        name: "fs_edit",
        description:
          "Replaces a string (not a pattern) in one text file. Nothing is changed when it is not there, or is there more than once without `all`.",
        inputSchema: {
          type: "object",
          properties: {
            path,
            oldText: {
              type: "string",
              minLength: 1,
              description: "What to replace, exactly as the file has it, line ends included",
            },
            newText: { type: "string", description: "What to put there" },
            all: { type: "boolean", description: "Replace each one (default false)" },
          },
          required: ["path", "oldText", "newText"],
          additionalProperties: false,
        },
        annotations,
      },
      {
        name: "fs_delete",
        description: "Deletes one file, never a directory.",
        inputSchema: {
          type: "object",
          properties: { path },
          required: ["path"],
          additionalProperties: false,
        },
        annotations,
      },
    ]);
  });

  it("are no tools of a run that may only read", () => {
    for (const name of ["fs_write", "fs_edit", "fs_delete"]) {
      const args = { path: "a", content: "", oldText: "a", newText: "b" };
      expect(parseCall(name, args)).toBeUndefined();
      expect(parseCall(name, args, false)).toBeUndefined();
      expect(parseCall(name, args, true)).toBeDefined();
    }
  });

  it("take their arguments", () => {
    expect(parseCall("fs_write", { path: "a/b", content: "" }, true)).toEqual({
      tool: "fs_write",
      segments: ["a", "b"],
      content: "",
    });
    const edit = { path: "a", oldText: "x", newText: "" };
    const call = { tool: "fs_edit", segments: ["a"], oldText: "x", newText: "", all: false };
    expect(parseCall("fs_edit", edit, true)).toEqual(call);
    expect(parseCall("fs_edit", { ...edit, all: true }, true)).toEqual({ ...call, all: true });
    expect(parseCall("fs_delete", { path: "a" }, true)).toEqual({
      tool: "fs_delete",
      segments: ["a"],
    });
    expect(parseCall("fs_read", { path: "a" }, true)).toMatchObject({ tool: "fs_read" });
  });

  const PATH = "path must be a path inside the work tree, relative to its top, without ..";
  it.each([
    ["fs_write", { content: "x" }, PATH],
    ["fs_write", { path: "/etc/x", content: "x" }, PATH],
    ["fs_write", { path: "a/../../x", content: "x" }, PATH],
    ["fs_write", { path: "a\0", content: "x" }, PATH],
    ["fs_write", { path: "a" }, "content must be a string without half a character"],
    ["fs_write", { path: "a", content: 1 }, "content must be a string without half a character"],
    [
      "fs_write",
      { path: "a", content: "\ud800" },
      "content must be a string without half a character",
    ],
    ["fs_write", { path: "a", content: "x", mode: 511 }, 'unknown argument "mode"'],
    ["fs_edit", { path: "../a", oldText: "x", newText: "y" }, PATH],
    ["fs_edit", { path: "a", newText: "y" }, "oldText must be a string without half a character"],
    ["fs_edit", { path: "a", oldText: "x" }, "newText must be a string without half a character"],
    ["fs_edit", { path: "a", oldText: "", newText: "y" }, "oldText must not be empty"],
    ["fs_edit", { path: "a", oldText: "x", newText: "x" }, "newText is the same as oldText"],
    ["fs_edit", { path: "a", oldText: "x", newText: "y", all: 1 }, "all must be true or false"],
    ["fs_delete", {}, PATH],
    ["fs_delete", { path: ".." }, PATH],
  ])("refuse %s %j", (name, args, problem) => {
    expect(parseCall(name, args, true)).toEqual({ problem });
  });

  const writes = (path: string) =>
    [
      ["fs_write", { path, content: "x" }],
      ["fs_edit", { path, oldText: "x", newText: "y" }],
      ["fs_delete", { path }],
    ] as const;

  it.each(["a/", "a//", "a/.", "a/./", "d/a/", "./", "./."])(
    "refuse %j, which names a directory, and those that read do not",
    (path) => {
      for (const [name, args] of writes(path))
        expect(parseCall(name, args, true)).toEqual({
          problem: "path must name a file: it ends as a directory's does",
        });
      for (const name of ["fs_read", "fs_list"])
        expect(parseCall(name, { path }, true)).toMatchObject({ tool: name });
    },
  );

  it("take a name that ends with a dot, or starts with one", () => {
    for (const path of ["a.", "d/a.", "d/...", ".a", "./a", "d//a"])
      for (const [name, args] of writes(path))
        expect(parseCall(name, args, true)).toMatchObject({ tool: name });
  });

  it("refuse half a character in a path, and take a whole one", () => {
    for (const path of ["a\ud800", "\udc00", "d\ud800/a"])
      for (const [name, args] of writes(path))
        expect(parseCall(name, args, true)).toEqual({
          problem: "path must be a string without half a character",
        });
    for (const path of ["a\u{1f600}", "a\ufffd"])
      for (const [name, args] of writes(path))
        expect(parseCall(name, args, true)).toMatchObject({ tool: name, segments: [path] });
  });

  it("take a path of 800 bytes, and none longer: a deeper tree could not be sealed", () => {
    const path = `${"d/".repeat(100)}${"あ".repeat(200)}`;
    expect(Buffer.byteLength(path)).toBe(800);
    for (const [name, more] of [
      ["fs_write", { content: "" }],
      ["fs_edit", { oldText: "a", newText: "b" }],
      ["fs_delete", {}],
    ] as const) {
      expect(parseCall(name, { path, ...more }, true)).toMatchObject({ tool: name });
      expect(parseCall(name, { path: `${path}x`, ...more }, true)).toEqual({
        problem: "path must be at most 800 bytes",
      });
    }
    expect(parseCall("fs_read", { path: `${path}x` }, true)).toMatchObject({ tool: "fs_read" });
  });

  it("take arguments of 1 Mi characters as JSON, escapes counted, and none longer", () => {
    expect(MAX_ARGS).toBe(1_048_576);
    const args = (content: string) => ({ path: "a", content });
    const room = MAX_ARGS - JSON.stringify(args("")).length;
    expect(parseCall("fs_write", args("a".repeat(room)), true)).toMatchObject({ tool: "fs_write" });
    const problem = {
      problem: "too large: the arguments are over the limit of 1048576 characters as JSON",
    };
    expect(parseCall("fs_write", args("a".repeat(room + 1)), true)).toEqual(problem);
    // Each is six characters on codex's line.
    expect(parseCall("fs_write", args("\u0001".repeat(room / 2)), true)).toEqual(problem);
    expect(
      parseCall("fs_edit", { path: "a", oldText: "x", newText: "y".repeat(MAX_ARGS) }, true),
    ).toEqual(problem);
  });
});

describe("replaceText", () => {
  const edit = (text: string, oldText: string, newText: string, all = false) =>
    replaceText(text, { oldText, newText, all });
  const TWICE = {
    problem: "oldText is there more than once: give more of what is around it, or all: true",
  };

  it("replaces the one there is, and nothing in the new text stands for anything", () => {
    expect(edit("a b c", "b", "$&$1$$")).toEqual({ text: "a $&$1$$ c", count: 1 });
    expect(edit("abc", "abc", "")).toEqual({ text: "", count: 1 });
    expect(edit("x.c abc", "x.c", "y")).toEqual({ text: "y abc", count: 1 });
  });

  it("changes nothing when it is not there, or more than once unasked", () => {
    expect(edit("abc", "B", "x")).toEqual({
      problem: "oldText is not in the file: read it again, spaces and line ends count",
    });
    expect(edit("abc", "B", "x", true)).toHaveProperty("problem");
    expect(edit("a a", "a", "x")).toEqual(TWICE);
    // Which of the two is meant is as unclear when they overlap.
    expect(edit("aaa", "aa", "x")).toEqual(TWICE);
  });

  it("replaces each when asked, from the start on, and counts them", () => {
    expect(edit("a-a-a", "a", "bb", true)).toEqual({ text: "bb-bb-bb", count: 3 });
    expect(edit("aaa", "aa", "x", true)).toEqual({ text: "xa", count: 1 });
  });

  it("makes a file of the largest size in bytes, and none larger", () => {
    expect(MAX_FILE).toBe(4_194_304);
    const text = `ab${"x".repeat(MAX_FILE - 5)}`;
    // Bytes, not characters: "あ" is three.
    expect(edit(text, "ab", "あab")).toHaveProperty("count", 1);
    expect(edit(text, "ab", "あabc")).toHaveProperty("problem");
    expect(edit(text, "ab", "abcde")).toHaveProperty("count", 1);
    expect(edit(text, "ab", "abcdef")).toEqual({
      problem: "too large: it would hold 4194305 bytes, over the limit of 4194304",
    });
    expect(edit("aa", "a", "b".repeat(MAX_FILE / 2), true)).toHaveProperty("count", 2);
    expect(edit("aaa", "a", "b".repeat(MAX_FILE / 2), true)).toHaveProperty("problem");
  });
});
