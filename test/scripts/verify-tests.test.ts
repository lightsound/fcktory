import { describe, expect, it } from "vitest";
import { failedTests } from "../../scripts/verify-tests.ts";

const test = (fullName: string, message?: string) => ({
  status: message === undefined ? "passed" : "failed",
  fullName,
  failureMessages: message === undefined ? [] : [message],
});

describe("failedTests: what Gate 4 says of a run that failed", () => {
  it("names each failed test by file, with the first line of its error", () => {
    expect(
      failedTests(
        {
          testResults: [
            {
              name: "/repo/test/a.test.ts",
              status: "failed",
              assertionResults: [
                test("a passes"),
                test("a fails", "\u001b[31mAssertionError: expected 1 to be 2\u001b[39m\n    at x"),
                test("a throws nothing", ""),
              ],
            },
            { name: "/repo/test/b.test.ts", status: "passed", assertionResults: [test("b")] },
          ],
        },
        "/repo",
      ),
    ).toBe(
      "test/a.test.ts > a fails\n    AssertionError: expected 1 to be 2\n" +
        "test/a.test.ts > a throws nothing\n    (no message)",
    );
  });

  it("names a file that failed before any test ran", () => {
    expect(
      failedTests(
        {
          testResults: [
            {
              name: "/repo/test/c.test.ts",
              status: "failed",
              message: "\nSyntaxError: no\n  at y",
              assertionResults: [],
            },
          ],
        },
        "/repo",
      ),
    ).toBe("test/c.test.ts\n    SyntaxError: no");
  });

  it("stops at ten, counts the rest, and cuts a long line", () => {
    const many = Array.from({ length: 12 }, (_, i) => test(`t${i}`, "x".repeat(400)));
    const said = failedTests(
      { testResults: [{ name: "/repo/d", status: "failed", assertionResults: many }] },
      "/repo",
    ).split("\n");
    expect(said).toHaveLength(21);
    expect(said[1]).toBe(`    ${"x".repeat(300)}`);
    expect(said[18]).toBe("d > t9");
    expect(said[20]).toBe("and 2 more");
  });

  it("says nothing of a report without failures", () => {
    expect(failedTests({ testResults: [] }, "/repo")).toBe("");
    expect(failedTests({}, "/repo")).toBe("");
  });
});
