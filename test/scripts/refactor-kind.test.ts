import { describe, expect, it } from "vitest";
import { type Changed, definitionsOf, judge, judgedBy } from "../../scripts/refactor-kind.ts";

/* What kind of tidying a change is, by what is in it alone (AGENTS.md「動きを変えない整理」). */

const CORE = ["src/engine/decide.ts", "src/store/**"];
const file = (path: string, before?: string, after?: string): Changed => ({ path, before, after });
const kindOf = (changes: ReadonlyArray<Changed>, core = CORE) => judge(changes, core).kind;
const whyOf = (changes: ReadonlyArray<Changed>, core = CORE) => judge(changes, core).why;

const PAR = "const par = (a: number, b: number): number => a - b;\n";
const DECIDE = `import { x } from "./x.ts";\n${PAR}export const decide = () => par(x, 1);\n`;

describe("the definitions of a source", () => {
  it("are read without imports, the word export, comments, layout and closing commas", () => {
    const wide = `import { a } from "./a.ts";\n/** Adds. */\nexport const add = (a: number, b: number) => [a, b]; // both\nexport { a };\nexport * from "./b.ts";\n`;
    const narrow = `const add = (\n  a: number,\n  b: number,\n) => [\n  a,\n  b,\n];\n`;
    expect(definitionsOf("a.ts", wide)).toEqual(definitionsOf("a.ts", narrow));
    expect(definitionsOf("a.ts", wide)).toEqual(["const add=(a:number,b:number)=>[a,b];"]);
  });

  it("have a comment between two words as a space, and a text as it is written", () => {
    expect(
      definitionsOf("a.ts", `export const a = typeof/* of */b === "a  b" ? \`\${ b } c\` : /a b/;`),
    ).toEqual(['const a=typeof b==="a  b"?`${b} c`:/a b/;']);
  });

  it.each([
    ['const s = "a b";', 'const s = "a  b";'],
    ["const s = `a ${x} b`;", "const s = `a ${x}  b`;"],
    ["const r = /a b/;", "const r = /a  b/;"],
    ["const f = (a: number, b: number) => a - b;", "const f = (a: number, b: number) => b - a;"],
    [
      "const f = (a: Set<string>, inb: string) => a in b;",
      "const f = (a: Set<string>, inb: string) => ainb;",
    ],
    ["const f = (a: number, b: number) => a - -b;", "const f = (a: number, b: number) => a-- - b;"],
    ["const f = () => [1, ,];", "const f = () => [1];"],
    ["const f = () => { return; 1; };", "const f = () => { return 1; };"],
    ["const s = `a${ x }b`;", "const s = `a ${x}b`;"],
  ])("keep every space of a text, and the order of what is said: %s", (one, other) => {
    expect(definitionsOf("a.ts", one)).not.toEqual(definitionsOf("a.ts", other));
  });
});

describe("a test, as what judges", () => {
  it("is the same when only what it imports and the files it names are other", () => {
    const before = `import { f } from "../../src/ir/doctor.ts";\nit("f", { owns: ["src/ir/doctor.ts#f"] }, () => expect(f(1)).toBe(2));\n`;
    const after = `import { f } from "../../src/ir/doctor/strict-schema.ts";\nit(\n  "f",\n  { owns: ["src/ir/doctor/strict-schema.ts#f"] },\n  () => expect(f(1)).toBe(2),\n);\n`;
    expect(judgedBy("a.test.ts", before)).toBe(judgedBy("a.test.ts", after));
  });

  it("is another when what it expects is", () => {
    const before = `it("f", () => expect(f(1)).toBe(2));\n`;
    expect(judgedBy("a.test.ts", before)).not.toBe(judgedBy("a.test.ts", before.replace("2", "3")));
  });
});

describe("a move", () => {
  it("has every definition as before, in whatever file, exported or not", () => {
    const changes = [
      file(
        "src/engine/decide.ts",
        DECIDE,
        `import { par } from "./par.ts";\nimport { x } from "./x.ts";\nexport const decide = () => par(x, 1);\n`,
      ),
      file(
        "src/engine/par.ts",
        undefined,
        `export const par = (\n  a: number,\n  b: number,\n): number => a - b;\n`,
      ),
    ];
    expect(judge(changes, [...CORE, "src/engine/par.ts"])).toEqual({ kind: "move", why: [] });
  });

  it("may change what a test imports, and where an accepted mutant is", () => {
    const accepted = (where: string) =>
      JSON.stringify({ [where]: { reason: "never read", where } });
    const changes = [
      file("src/store/a.ts", PAR, ""),
      file("src/store/b.ts", "", PAR),
      file(
        "test/store/a.test.ts",
        `import { par } from "../../src/store/a.ts";\nit("par", () => expect(par(2, 1)).toBe(1));\n`,
        `import { par } from "../../src/store/b.ts";\nit("par", () => expect(par(2, 1)).toBe(1));\n`,
      ),
      file("mutator.accepted.json", accepted("src/store/a.ts:1:1"), accepted("src/store/b.ts:1:1")),
    ];
    expect(judge(changes, CORE)).toEqual({ kind: "move", why: [] });
  });

  it("may take a file that is not TypeScript elsewhere whole, and change the documents", () => {
    const changes = [
      file("src/sandbox/a.sb", "(deny default)", undefined),
      file("src/sandbox/mac/a.sb", undefined, "(deny default)"),
      file("docs/verify.md", "a", "b"),
      file("AGENTS.md", "a", "b"),
      file("test/a.test.ts", undefined, `it("a", () => {});`),
    ];
    expect(judge(changes, CORE)).toEqual({ kind: "move", why: [] });
  });

  it("may put what was outside the core in a new file outside it, beside a core file's imports", () => {
    const changes = [
      file(
        "src/engine/decide.ts",
        `import { sim } from "./simulate.ts";\n${PAR}`,
        `import { sim } from "../sim/simulate.ts";\n${PAR}`,
      ),
      file("src/engine/simulate.ts", "export const sim = 1;\n", undefined),
      file("src/sim/simulate.ts", undefined, "export const sim = 1;\n"),
    ];
    expect(judge(changes, CORE)).toEqual({ kind: "move", why: [] });
  });

  it("may take a file of the core away when all that was in it is in the core still", () => {
    const changes = [
      file("src/engine/decide.ts", PAR, undefined),
      file("src/store/decide.ts", undefined, PAR),
      file(
        "mutation-core.json",
        JSON.stringify({ core: CORE }),
        JSON.stringify({ core: ["src/store/**"] }),
      ),
    ];
    expect(judge(changes, ["src/store/**"])).toEqual({ kind: "move", why: [] });
  });
});

describe("a split", () => {
  it("has definitions that are written anew, and says which", () => {
    const after = `import { x } from "./x.ts";\nconst par = (a: number, b: number): number => a - b;\nconst one = () => 1;\nexport const decide = () => par(x, one());\n`;
    expect(judge([file("src/engine/decide.ts", DECIDE, after)], CORE)).toEqual({
      kind: "split",
      why: [
        "- const decide=()=>par(x,1);",
        "+ const one=()=>1;",
        "+ const decide=()=>par(x,one());",
      ],
    });
  });
});

describe("neither", () => {
  it.each([
    [
      "a test that expects something else",
      file(
        "test/a.test.ts",
        `it("a", () => expect(1).toBe(1));`,
        `it("a", () => expect(1).toBe(2));`,
      ),
      "test/a.test.ts: a test is changed in more than what it imports",
    ],
    [
      "a test that is skipped",
      file("test/a.test.ts", `it("a", () => {});`, `it.skip("a", () => {});`),
      "test/a.test.ts: a test is changed in more than what it imports",
    ],
    [
      "a test that is removed",
      file("test/a.test.ts", `it("a", () => {});`, undefined),
      "test/a.test.ts: a test is removed",
    ],
    [
      "a stored shape that is changed",
      file("src/schema/types.ts", "export type A = 1;", "export type A = 2;"),
      "src/schema/types.ts is changed",
    ],
    [
      "the layers' rules that are changed",
      file(".fallowrc.jsonc", "{}", "{ }"),
      ".fallowrc.jsonc is changed",
    ],
    ["a dependency that is changed", file("package.json", "{}", "{ }"), "package.json is changed"],
    [
      "the mutation's settings that are changed",
      file("mutator.config.json", "{}", "{ }"),
      "mutator.config.json is changed",
    ],
    [
      "a script of the checks that is changed",
      file("scripts/verify.ts", "", "1;"),
      "scripts/verify.ts is changed",
    ],
    [
      "what a test reads that is changed",
      file("test/fixtures/a.json", "{}", "{ }"),
      "test/fixtures/a.json: what a test reads is changed",
    ],
    [
      "a file of src that is not TypeScript and is changed",
      file("src/sandbox/a.sb", "(deny default)", "(allow default)"),
      "src/sandbox/a.sb: changed, and not TypeScript",
    ],
    [
      "a file of src that is not TypeScript and is new",
      file("src/sandbox/a.sb", undefined, "(allow default)"),
      "src/sandbox/a.sb: changed, and not TypeScript",
    ],
    [
      "a new line shut out of mutation",
      file("src/cli/a.ts", PAR, `// mutator-disable-next-line: too slow\n${PAR}`),
      "shut out of mutation, and was not: // mutator-disable-next-line: too slow",
    ],
    [
      "a mutant accepted anew",
      file(
        "mutator.accepted.json",
        "{}",
        JSON.stringify({ k: { reason: "new", where: "src/a.ts:1:1" } }),
      ),
      "mutator.accepted.json: a surviving mutant is accepted that was not before",
    ],
  ])("is a change with %s", (_, change, why) => {
    expect(judge([change], CORE)).toEqual({ kind: "neither", why: [why] });
  });

  it("is a change that takes a file out of the core's list", () => {
    const lists = file(
      "mutation-core.json",
      JSON.stringify({ core: CORE }),
      JSON.stringify({ core: ["src/store/**"] }),
    );
    expect(whyOf([lists], ["src/store/**"])).toEqual([
      "mutation-core.json: src/engine/decide.ts leaves the core",
    ]);
  });

  it("is a definition moved from the core into a new file that the core does not name", () => {
    const changes = [
      file(
        "src/engine/decide.ts",
        DECIDE,
        `import { par } from "./par.ts";\nimport { x } from "./x.ts";\nexport const decide = () => par(x, 1);\n`,
      ),
      file("src/engine/par.ts", undefined, `export ${PAR}`),
    ];
    expect(whyOf(changes)).toEqual(["leaves the core: const par=(a:number,b:number):number=>a-b;"]);
  });

  it("is what is cut out of a definition of the core and put outside it, new file or not", () => {
    const cut = `import { one } from "./one.ts";\nimport { x } from "./x.ts";\n${PAR}export const decide = () => par(x, one());\n`;
    const one = "export const one = () => 1;\n";
    const why = ["written anew outside the core, with one of the core: const one=()=>1;"];
    const fresh = [
      file("src/engine/decide.ts", DECIDE, cut),
      file("src/engine/one.ts", undefined, one),
    ];
    expect(whyOf(fresh)).toEqual(why);
    expect(kindOf(fresh, [...CORE, "src/engine/one.ts"])).toBe("split");
    const old = [
      file("src/engine/decide.ts", DECIDE, cut),
      file("src/engine/one.ts", "export const two = 2;\n", `export const two = 2;\n${one}`),
    ];
    expect(whyOf(old)).toEqual(why);
  });

  it("is a definition moved from the core into a file that was there, outside it", () => {
    const changes = [
      file(
        "src/engine/decide.ts",
        DECIDE,
        `import { par } from "./drive.ts";\nimport { x } from "./x.ts";\nexport const decide = () => par(x, 1);\n`,
      ),
      file(
        "src/engine/drive.ts",
        "export const drive = 1;\n",
        `export const drive = 1;\nexport ${PAR}`,
      ),
    ];
    expect(whyOf(changes)).toEqual(["leaves the core: const par=(a:number,b:number):number=>a-b;"]);
    expect(kindOf(changes, [...CORE, "src/engine/drive.ts"])).toBe("move");
  });
});
