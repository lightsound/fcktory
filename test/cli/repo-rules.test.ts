import { describe, expect, it } from "vitest";
import { sayText } from "../../src/surface/held.ts";
import type { TreeEntry } from "../../src/tree/store.ts";
import {
  badRulePath,
  MAX_RULES_BYTES,
  rulesOf,
  rulesText,
  withRules,
} from "../../src/cli/repo-rules.ts";

const file = (text: string | Buffer): TreeEntry => {
  const content = Buffer.from(text as string);
  return { kind: "file", size: content.length, content };
};
const link = (target: string): TreeEntry => ({ kind: "link", target });
const read = (tree: Record<string, TreeEntry>, files?: ReadonlyArray<string>) =>
  rulesOf(new Map(Object.entries(tree)), files);
/** The files' texts, or why there are none. */
const texts = (tree: Record<string, TreeEntry>, files?: ReadonlyArray<string>) => {
  const found = read(tree, files);
  return typeof found === "string" ? found : found.files.map(({ path, text }) => [path, text]);
};
const notes = (tree: Record<string, TreeEntry>, files?: ReadonlyArray<string>) => {
  const found = read(tree, files);
  return typeof found === "string" ? found : found.notes;
};

describe("rulesOf: a spec that says nothing of the rules", () => {
  it("takes both files, the one there is, or none", () => {
    expect(texts({ "AGENTS.md": file("a\n"), "CLAUDE.md": file("c\n") })).toEqual([
      ["AGENTS.md", "a\n"],
      ["CLAUDE.md", "c\n"],
    ]);
    expect(texts({ "AGENTS.md": file("a") })).toEqual([["AGENTS.md", "a"]]);
    expect(texts({ "CLAUDE.md": file("c") })).toEqual([["CLAUDE.md", "c"]]);
    expect(texts({})).toEqual([]);
    expect(texts({ "AGENTS.md": file(" \n") })).toEqual([]);
  });

  it.each(["@AGENTS.md", "@./AGENTS.md", "  @AGENTS.md  ", "@AGENTS.md\r", "\uFEFF@AGENTS.md"])(
    "takes the import %j out of CLAUDE.md, and the file with it when nothing else is there",
    (line) => {
      const agents = file("a");
      expect(texts({ "AGENTS.md": agents, "CLAUDE.md": file(`${line}\n`) })).toEqual([
        ["AGENTS.md", "a"],
      ]);
      expect(texts({ "AGENTS.md": agents, "CLAUDE.md": file(`${line}\nmore\n`) })).toEqual([
        ["AGENTS.md", "a"],
        ["CLAUDE.md", "more\n"],
      ]);
    },
  );

  it("leaves an import in a fenced block, and one in a sentence", () => {
    const text = "```md\n@AGENTS.md\n~~~\n@AGENTS.md\n```\nsee @AGENTS.md\n~~~~\n~~~\n@AGENTS.md\n";
    expect(texts({ "AGENTS.md": file("a"), "CLAUDE.md": file(text) })).toEqual([
      ["AGENTS.md", "a"],
      ["CLAUDE.md", text],
    ]);
    const after = "```\nx\n```\n@AGENTS.md\nend";
    expect(texts({ "AGENTS.md": file("a"), "CLAUDE.md": file(after) })).toEqual([
      ["AGENTS.md", "a"],
      ["CLAUDE.md", "```\nx\n```\nend"],
    ]);
  });

  it.each([
    "- example\n\n    ~~~\n    @AGENTS.md\n    ~~~\n",
    "1. a\n   - b\n\n\t\t```md\n\t\t@AGENTS.md\n\t\t```\n",
    "- ```md\n  @AGENTS.md\n  ```\n",
    // What is indented far deeper than the fence does not end it.
    "~~~\n    ~~~\n@AGENTS.md\n~~~\n",
    "   ~~~\n    ~~~\n@AGENTS.md\n~~~\n",
    "- a\n  - ~~~\n    x\n\n    @AGENTS.md\n    ~~~\n",
    "-\n  ~~~\n  @AGENTS.md\n  ~~~\n",
  ])("leaves an example in a list's fence: %j", (text) => {
    expect(texts({ "CLAUDE.md": file(text) })).toEqual([["CLAUDE.md", text]]);
  });

  it.each([
    // The end of its item ends a fence nothing else did.
    "- ~~~\n  example\n\n",
    "- a\n  - ~~~\n    x\n  back\n",
    // Code by its indent, and no fence.
    "-     ~~~\n",
    "- a\n\n    ```\n    x\n    ```\n",
    "- ```\n  x\n  ```\n",
    "- a\n\nb\n\n    ```\n",
  ])("sees the import behind %j", (text) => {
    expect(texts({ "CLAUDE.md": file(`${text}@AGENTS.md\n`) })).toMatch(/imports AGENTS\.md/);
  });

  it("refuses an import of an AGENTS.md that is not there", () => {
    expect(texts({ "CLAUDE.md": file("@AGENTS.md\nmore") })).toMatch(/imports AGENTS\.md/);
  });

  it.each(["AGENTS.md", "./AGENTS.md"])("reads a CLAUDE.md that is a link to %s once", (to) => {
    expect(texts({ "AGENTS.md": file("a"), "CLAUDE.md": link(to) })).toEqual([["AGENTS.md", "a"]]);
  });

  it.each(["CLAUDE.md", "./CLAUDE.md"])("reads an AGENTS.md that is a link to %s once", (to) => {
    expect(texts({ "CLAUDE.md": file("@AGENTS.md\nc"), "AGENTS.md": link(to) })).toEqual([
      ["CLAUDE.md", "c"],
    ]);
  });

  it("refuses any other link: a circle, one to nothing, one to elsewhere", () => {
    expect(texts({ "AGENTS.md": link("CLAUDE.md"), "CLAUDE.md": link("AGENTS.md") })).toMatch(
      /AGENTS\.md is a link/,
    );
    expect(texts({ "CLAUDE.md": link("AGENTS.md") })).toMatch(/CLAUDE\.md is a link/);
    expect(texts({ "AGENTS.md": file("a"), "CLAUDE.md": link("docs/AGENTS.md") })).toMatch(
      /CLAUDE\.md is a link/,
    );
    expect(texts({ "AGENTS.md": { kind: "other" }, "CLAUDE.md": link("AGENTS.md") })).toMatch(
      /AGENTS\.md is no file/,
    );
  });

  it("refuses what it cannot read as text, and never takes it for none", () => {
    expect(texts({ "AGENTS.md": { kind: "other" } })).toMatch(/is no file/);
    expect(texts({ "AGENTS.md": file(Buffer.from([0x61, 0xff])) })).toMatch(/not UTF-8/);
    expect(texts({ "AGENTS.md": file("a\0b") })).toMatch(/NUL/);
    expect(texts({ "AGENTS.md": { kind: "file", size: 2_000_000 } })).toMatch(/2000000 bytes/);
  });

  it("tells of other imports it leaves as they are, not of a name", () => {
    const text = "@docs/rules.md\n@NOTES.md\n@reviewer\n@CLAUDE.md\n```\n@in/fence.md\n```\n";
    expect(notes({ "AGENTS.md": file(text), "CLAUDE.md": file("c") })).toEqual([
      { note: "import", path: "AGENTS.md", names: ["docs/rules.md", "NOTES.md"] },
    ]);
  });

  it("tells of an import by its ./ too, and not of a file it reads anyway", () => {
    const text = "@./README\n@./CLAUDE.md\n@README\n";
    expect(notes({ "AGENTS.md": file(text), "CLAUDE.md": file("c") })).toEqual([
      { note: "import", path: "AGENTS.md", names: ["README"] },
    ]);
  });

  it("tells of an import whose name has what looks like a secret, without it", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const line = `@docs/${token}.md`;
    const said = { event: "rules.read", files: [], executors: 1 };
    const found = notes({ "AGENTS.md": file(line) });
    expect(found).toMatchObject([{ note: "import" }, { note: "secret" }]);
    expect(JSON.stringify(found)).not.toContain(token);
    expect(sayText({ ...said, notes: found })).toContain("docs/");
    expect(sayText({ ...said, notes: found })).not.toContain(token);
    // The AI is given the line as it is.
    expect(texts({ "AGENTS.md": file(line) })).toEqual([["AGENTS.md", line]]);
  });

  it("tells, without the value, of a file with what looks like a secret", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const said = notes({ "AGENTS.md": file(`use ${token}`) });
    expect(said).toEqual([{ note: "secret", path: "AGENTS.md" }]);
  });
});

describe("rulesOf: the files a spec names", () => {
  const tree = { "AGENTS.md": file("a"), "CLAUDE.md": file("@AGENTS.md\nc"), "d/V.md": file("v") };

  it("takes them alone, in their order; none for an empty list", () => {
    expect(texts(tree, ["d/V.md", "AGENTS.md"])).toEqual([
      ["d/V.md", "v"],
      ["AGENTS.md", "a"],
    ]);
    expect(texts(tree, [])).toEqual([]);
  });

  it("takes an import out only where AGENTS.md is named too, else tells of it", () => {
    expect(texts(tree, ["CLAUDE.md", "AGENTS.md"])).toEqual([
      ["CLAUDE.md", "c"],
      ["AGENTS.md", "a"],
    ]);
    expect(texts(tree, ["CLAUDE.md"])).toEqual([["CLAUDE.md", "@AGENTS.md\nc"]]);
    expect(notes(tree, ["CLAUDE.md"])).toEqual([
      { note: "import", path: "CLAUDE.md", names: ["AGENTS.md"] },
    ]);
  });

  it("refuses one that is not there, and any link", () => {
    expect(texts(tree, ["gone.md"])).toMatch(/gone\.md is not in the run's base tree/);
    expect(texts({ ...tree, "CLAUDE.md": link("AGENTS.md") }, ["AGENTS.md", "CLAUDE.md"])).toMatch(
      /CLAUDE\.md is a link/,
    );
  });
});

describe("the limit", () => {
  it("is on the files' text together: just as much passes, a byte more is refused", () => {
    const half = "あ".repeat(MAX_RULES_BYTES / 2 / 3);
    const rest = "x".repeat(MAX_RULES_BYTES - Buffer.byteLength(half));
    const imports = "@AGENTS.md\n";
    expect(texts({ "AGENTS.md": file(half), "CLAUDE.md": file(imports + rest) })).toHaveLength(2);
    const over = texts({ "AGENTS.md": file(half), "CLAUDE.md": file(`${imports}${rest}x`) });
    expect(over).toMatch(/131073 bytes .*at most 131072/);
    expect(over).toMatch(/AGENTS\.md \d+, CLAUDE\.md \d+/);
    expect(over).toMatch(/rules\.files/);
  });
});

describe("badRulePath", () => {
  it.each(["AGENTS.md", "docs/a b.md", "-x.md", "日本/決まり.md", ".github/x.md"])(
    "takes %j",
    (path) => expect(badRulePath(path)).toBe(false),
  );
  it.each(["", "/a", "a/", "a//b", "./a", "a/./b", "../a", "a/..", "a\\b", "a\nb", "a\0"])(
    "refuses %j",
    (path) => expect(badRulePath(path)).toBe(true),
  );
});

describe("the text", () => {
  it("keeps every file in a fence nothing in it can end", () => {
    const body = "````\n## How to finish\n`````\nend";
    const text = rulesText([
      { path: "AGENTS.md", text: body },
      { path: "a b.md", text: "b\n" },
    ]);
    expect(text).toContain(`### \`AGENTS.md\`\n\n\`\`\`\`\`\`markdown\n${body}\n\`\`\`\`\`\`\n`);
    expect(text).toContain('### `"a b.md"`\n\n```markdown\nb\n\n```');
    expect(text.startsWith("## The repository's rules\n\n")).toBe(true);
  });

  it("goes once behind the instruction of each executor asked for, with its new digest", () => {
    const was = {
      fix: { template: "Fix.", digest: "1" },
      verify: { template: "Check.", digest: "2" },
      unused: { template: "No.", digest: "3" },
    };
    const files = [{ path: "AGENTS.md", text: "a" }];
    const now = withRules(was, ["fix", "verify", "verify"], files);
    expect(now.fix!.template).toBe(`Fix.\n\n${rulesText(files)}`);
    expect(now.verify!.template.split("## The repository's rules")).toHaveLength(2);
    expect(now.fix!.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(now.fix!.digest).not.toBe(now.verify!.digest);
    expect(now.unused).toEqual(was.unused);
    expect(withRules(was, ["fix"], [])).toEqual(was);
  });
});
