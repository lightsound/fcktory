import { relative } from "node:path";
import { stripVTControlCharacters } from "node:util";

/** The part of vitest's JSON report that says what failed. */
interface TestReport {
  readonly testResults?: ReadonlyArray<{
    readonly name: string;
    readonly status: string;
    readonly message?: string;
    readonly assertionResults: ReadonlyArray<{
      readonly status: string;
      readonly fullName: string;
      readonly failureMessages?: ReadonlyArray<string> | null;
    }>;
  }>;
}

const MOST = 10;
const MOST_CHARACTERS = 300;

const firstLine = (message: string | undefined): string =>
  stripVTControlCharacters(message ?? "")
    .trim()
    .split("\n")[0]!
    .slice(0, MOST_CHARACTERS) || "(no message)";

/** Each failed test, or file that failed before its tests, with its error's first line. */
export const failedTests = (report: TestReport, root: string): string => {
  const failed = (report.testResults ?? []).flatMap((file) => {
    const name = relative(root, file.name);
    const tests = file.assertionResults.filter(({ status }) => status === "failed");
    return tests.length === 0 && file.status === "failed"
      ? [`${name}\n    ${firstLine(file.message)}`]
      : tests.map(
          (test) => `${name} > ${test.fullName}\n    ${firstLine(test.failureMessages?.[0])}`,
        );
  });
  return [
    ...failed.slice(0, MOST),
    ...(failed.length > MOST ? [`and ${failed.length - MOST} more`] : []),
  ].join("\n");
};
