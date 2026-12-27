import { describe, expect, it } from "vitest";
import { searchGist } from "../../../src/sandbox/ai/search-gist.ts";

const SECRET = "correct-horse-battery";

describe("searchGist", () => {
  it("is the tool and its words on one line, at most 80 characters", () => {
    expect(searchGist("web", "node\r\n\u200b26\tlts", [])).toBe("web: node 26 lts");
    expect(searchGist("web", "x".repeat(200), [])).toBe(`web: ${"x".repeat(75)}`);
  });

  it("is the tool alone without words", () => {
    for (const words of [undefined, 26, {}, "", " \n"])
      expect(searchGist("web", words, [])).toBe("web");
  });

  it("takes a secret out before the cut, and one split by a character no one sees", () => {
    expect(searchGist("web", `${"x".repeat(65)} ${SECRET}`, [SECRET])).toBe(
      `web: ${"x".repeat(65)} …`,
    );
    expect(searchGist("web", `a ${SECRET.slice(0, 9)}\u200b${SECRET.slice(9)} b`, [SECRET])).toBe(
      "web: a … b",
    );
  });
});
