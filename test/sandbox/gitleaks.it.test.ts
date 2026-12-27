import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureGitleaks, gitleaksFinds } from "../../src/sandbox/ai/gitleaks.ts";
import { textsOf, whereSearched } from "../../src/sandbox/ai/secret-places.ts";

/*
 * The pinned gitleaks itself (FCK_GITLEAKS_IT=1; it is downloaded unless FCK_GITLEAKS_TOOLS names
 * a directory it is kept in). Every key here is made up, and joined from pieces as it is used.
 */

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const HEX = "0123456789abcdef";

let seed = 34;
/** `length` characters of `from`, the same in every run: a key's rule asks that it look random. */
const some = (length: number, from = LETTERS) =>
  Array.from({ length }, () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return from[(seed >> 8) % from.length];
  }).join("");

const github = () => ["ghp", some(36)].join("_");

describe.skipIf(process.env.FCK_GITLEAKS_IT !== "1")("the real gitleaks", () => {
  let root: string;
  let binary: string;
  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "fck-gl-it-")));
    binary = await Effect.runPromise(
      ensureGitleaks({ toolsDir: process.env.FCK_GITLEAKS_TOOLS ?? join(root, "tools") }),
    );
  }, 180_000);
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const finds = (...texts: ReadonlyArray<string | Uint8Array>) =>
    Effect.runPromise(gitleaksFinds(binary)(texts.map((text) => Buffer.from(text))));

  it("passes ordinary text, and none", async () => {
    expect(await finds()).toBe(false);
    expect(await finds("export const add = (a: number, b: number) => a + b;\n", "src/a.ts")).toBe(
      false,
    );
  });

  it.each([
    ["GitLab", () => ["glpat", some(20)].join("-")],
    ["npm", () => ["npm", some(36, LETTERS.slice(26))].join("_")],
    ["Stripe", () => ["sk", "live", some(24)].join("_")],
    ["Hugging Face", () => ["hf", some(34, LETTERS.slice(26, 52))].join("_")],
    ["SendGrid", () => ["SG", some(66, HEX)].join(".")],
  ])("finds a key of %s, in any of the texts", async (_name, key) => {
    expect(await finds("plain", `const key = "${key()}";\n`, "plain")).toBe(true);
  });

  it("finds a GitHub token after an escape and within base64", async () => {
    expect(await finds(`https://example.com/?a%3D${github()}`)).toBe(true);
    expect(await finds(Buffer.from(`token: ${github()}\n`).toString("base64"))).toBe(true);
  });

  it("tells the file it is in, and nothing of the key", async () => {
    const key = ["glpat", some(20)].join("-");
    const texts = Object.entries({ "a.ts": "plain", "src/b.ts": `x = "${key}"`, "c.ts": "" });
    const said = await Effect.runPromise(
      whereSearched(
        textsOf(
          texts.map(([path, content]) => ({ path, content })),
          texts.map(([path]) => path),
          { answer: "ok" },
        ),
        gitleaksFinds(binary),
        [],
      ),
    );
    expect(said).toBe("秘密らしいもの 1 件: src/b.ts（gitleaks）");
  });

  it("finds a key marked as allowed", async () => {
    expect(await finds(`const key = "${github()}"; // gitleaks:allow\n`)).toBe(true);
  });

  it("finds a key after a file that is no text", async () => {
    const tar = Buffer.concat([Buffer.alloc(257, "a"), Buffer.from("ustar")]);
    for (const mark of ["%PDF-1.4\n", "PK\x03\x04", "\x7fELF", "SQLite format 3\0", tar])
      expect(await finds(mark, github())).toBe(true);
  });

  it("goes by no config or list of exceptions of where this process runs", async () => {
    writeFileSync(join(root, ".gitleaks.toml"), '[allowlist]\nregexes = [".*"]\n');
    writeFileSync(join(root, ".gitleaksignore"), ":github-pat:1\n");
    const before = process.cwd();
    process.chdir(root);
    try {
      expect(await finds(github())).toBe(true);
    } finally {
      process.chdir(before);
    }
  });

  it("leaves out the generic rule, which takes ordinary words for a key", async () => {
    expect(await finds(`api_key = "${some(12)}-${some(12)}-${some(8)}"\n`)).toBe(false);
  });
});
