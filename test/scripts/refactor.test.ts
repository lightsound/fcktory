import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { kindSince } from "../../scripts/refactor.ts";

/* scripts/refactor.ts reads what is committed, from where the branch left its base. */

const roots: Array<string> = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const PAR = "export const par = (a: number, b: number): number => a - b;\n";
const BASE = {
  "mutation-core.json": JSON.stringify({ core: ["src/engine/decide.ts"] }),
  "src/engine/decide.ts": `${PAR}export const decide = () => par(2, 1);\n`,
  "test/decide.test.ts": `import { decide } from "../src/engine/decide.ts";\nit("decides", () => expect(decide()).toBe(1));\n`,
  "docs/a.md": "a\n",
};

/** A repository with `BASE` on main, and `files` (undefined: removed) committed on a branch off it. */
const branched = (files: Readonly<Record<string, string | undefined>>): string => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-refactor-")));
  roots.push(root);
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: root, stdio: "ignore" },
    );
  const commit = (all: Readonly<Record<string, string | undefined>>, message: string) => {
    for (const [path, text] of Object.entries(all)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      if (text === undefined) rmSync(join(root, path));
      else writeFileSync(join(root, path), text);
    }
    git("add", "-A");
    git("commit", "-q", "-m", message);
  };
  git("init", "-q", "-b", "main");
  commit(BASE, "base");
  git("checkout", "-q", "-b", "work");
  commit(files, "work");
  // main goes on after the branch left it: what it did then is not the branch's.
  git("checkout", "-q", "main");
  commit({ "src/engine/later.ts": "export const later = 1;\n" }, "later");
  git("checkout", "-q", "work");
  return root;
};

describe("the kind of a branch's tidying", () => {
  it("is a move when a definition goes to a new file of the core, and its file goes away", () => {
    const root = branched({
      "mutation-core.json": JSON.stringify({ core: ["src/engine/decide.ts", "src/engine/par.ts"] }),
      "src/engine/decide.ts": `import { par } from "./par.ts";\nexport const decide = () => par(2, 1);\n`,
      "src/engine/par.ts": PAR,
    });
    expect(kindSince(root, "main")).toEqual({
      kind: "move",
      lines: [expect.stringMatching(/^移動だけ（A）/)],
    });
  });

  it("is a split when a definition is written anew, and shows which", () => {
    const root = branched({
      "src/engine/decide.ts": `${PAR}const one = 1;\nexport const decide = () => par(2, one);\n`,
    });
    expect(kindSince(root, "main")).toEqual({
      kind: "split",
      lines: [
        expect.stringMatching(/^分割（B の前提を満たす）/),
        "  - const decide=()=>par(2,1);",
        "  + const one=1;",
        "  + const decide=()=>par(2,one);",
      ],
    });
  });

  it("is neither when the new file is not in the core as the branch has it", () => {
    const root = branched({
      "src/engine/decide.ts": `import { par } from "./par.ts";\nexport const decide = () => par(2, 1);\n`,
      "src/engine/par.ts": PAR,
    });
    expect(kindSince(root, "main")).toEqual({
      kind: "neither",
      lines: [
        expect.stringMatching(/^どちらでもない/),
        "  src/engine/par.ts: new beside a change to the core, and not in the core of mutation-core.json",
        "  leaves the core: const par=(a:number,b:number):number=>a-b;",
      ],
    });
  });

  it("is neither when a test is removed with the move", () => {
    const root = branched({
      "src/engine/decide.ts": `export const decide = () => par(2, 1);\n${PAR}`,
      "test/decide.test.ts": undefined,
    });
    expect(kindSince(root, "main").lines.slice(1)).toEqual([
      "  test/decide.test.ts: a test is removed",
    ]);
  });

  it("is none of them when no source is changed", () => {
    const root = branched({ "docs/a.md": "b\n" });
    expect(kindSince(root, "main")).toEqual({ kind: "none", lines: ["src の変更がありません。"] });
  });

  it("says no more than forty lines of what was rewritten", () => {
    const many = Array.from({ length: 45 }, (_, n) => `export const n${n} = ${n};\n`).join("");
    const root = branched({ "src/engine/decide.ts": `${BASE["src/engine/decide.ts"]}${many}` });
    const { lines } = kindSince(root, "main");
    expect(lines).toHaveLength(42);
    expect(lines.at(-1)).toBe("  ほか 5 件");
  });
});
