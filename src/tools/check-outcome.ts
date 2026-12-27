import { posix } from "node:path";
import type { BoxExit } from "../sandbox/types.ts";
import type { FailureKind } from "../schema/types.ts";

/*
 * How the engine reads a check's exit (REPORT 3b-1, 3b-4; docs/design/m2-contract.md §14;
 * docs/design/deps-store.md §10).
 * Pure: the shell that runs the box is src/tools/snapshot-runner.ts.
 */

/**
 * The count of passed tests in a TAP stream's final summary (`# pass N`, its last such
 * line), or undefined when it has none. The stream is node --test's own TAP reporter,
 * written to a file of its own, never the check's log (audit 3b-1 B1, B4).
 */
export const passedTests = (tap: string): number | undefined => {
  const last = [...tap.matchAll(/^# pass (\d+)$/gm)].at(-1);
  return last === undefined ? undefined : Number(last[1]);
};

/**
 * The count of passed tests in the report vitest's JSON reporter wrote to the runner's own file,
 * or undefined where it is none, or tells of a run that did not go well.
 */
export const passedInVitest = (text: string): number | undefined => {
  let report: unknown;
  try {
    report = JSON.parse(text);
  } catch {
    return undefined;
  }
  const { success, numPassedTests } = (report ?? {}) as Readonly<Record<string, unknown>>;
  return success === true && Number.isSafeInteger(numPassedTests)
    ? (numPassedTests as number)
    : undefined;
};

/**
 * The count of tests that neither failed nor were skipped in the JUnit report `bun test` wrote to
 * the runner's own file, by the counts of the whole run at its top; or undefined where it is none,
 * or tells of one that failed. What the tests are named is escaped, and no part of that tag.
 */
export const passedInBun = (text: string): number | undefined => {
  const top = /^<\?xml [^>]*>\s*<testsuites ([^>]*)>[^]*<\/testsuites>\s*$/.exec(text)?.[1];
  if (top === undefined) return undefined;
  const count = (name: string) => new RegExp(`(?:^| )${name}="(\\d+)"`).exec(top)?.[1];
  const [all, failed, skipped] = ["tests", "failures", "skipped"].map(count);
  if (all === undefined || failed !== "0" || skipped === undefined) return undefined;
  return Number(all) - Number(skipped);
};

/**
 * The version of the rules in this file and the runner's observation of the tests. It
 * is part of the runner's toolchain digest, so a proof made under other rules is never
 * reused (audit 3b-1 R2-B4). Bump it whenever a rule here changes.
 */
// judge-3: the driver's node is observed as node under any name (audit 3b-2 B3).
// judge-4: vitest is observed too (deps-store.md §10-3).
// judge-5: what follows an option without a value is node's script (#52, Sol A1).
// judge-6: the bun that installs is known by its bytes, wherever it is (deps-store.md §18, #59).
export const JUDGE_VERSION = "judge-6";

/**
 * How the runner reads a node command's arguments (audit 3b-1 R2-B1). A test run is
 * `node --test` with `--test` first; options after it are node's own up to the first
 * pattern, and nothing after `--` is read. Any other place or spelling of a test option
 * (`--test=…`, `--test_…`, `--test` after another option or a script) and any reporter
 * of the check's own would leave the runner unsure what node runs: refused.
 */
export const nodeTestMode = (
  args: ReadonlyArray<string>,
): { readonly mode: "test" | "plain" } | { readonly mode: "refused"; readonly why: string } => {
  const end = args.indexOf("--");
  const read = end === -1 ? args : args.slice(0, end);
  const testy = (arg: string) => /^--test($|[=_-])/.test(arg);
  if (read[0] === "--test") {
    const odd = read
      .slice(1)
      .find((arg) => /^--test[=_]/.test(arg) || arg.startsWith("--test-reporter"));
    return odd === undefined
      ? { mode: "test" }
      : { mode: "refused", why: `the runner sets node --test's reporters and form ('${odd}')` };
  }
  const odd = read.find(testy);
  return odd === undefined
    ? { mode: "plain" }
    : { mode: "refused", why: `node's test mode must be '--test', given first ('${odd}')` };
};

/** The programs of vitest and Vite+ in an installed node_modules. */
const VITEST_SCRIPT =
  /(?:^|\/)node_modules\/(?:vitest\/(?:vitest\.mjs|dist\/cli\.js)|\.bin\/vitest)$/;
const VP_SCRIPT = /(?:^|\/)node_modules\/(?:vite-plus\/bin|\.bin)\/(vp|vpr|vpx)$/;
/** Options that give node its program as a word, or as a name in package.json's scripts. */
const EVAL = /^(?:-e|-p|-pe|--eval|--print)(?:=|$)/;
const RUN = /^--run(?:=|$)/;

/**
 * Options of node's known to take no value: what follows one is no value of it. As node 26 runs
 * them, which refuses an option in the place of a value, so a value cannot look like one of these.
 */
export const VALUELESS: ReadonlyArray<string> = [
  "--abort-on-uncaught-exception",
  "--enable-source-maps",
  "--experimental-import-meta-resolve",
  "--experimental-strip-types",
  "--experimental-vm-modules",
  "--expose-gc",
  "--frozen-intrinsics",
  "--insecure-http-parser",
  "--no-addons",
  "--no-deprecation",
  "--no-warnings",
  "--pending-deprecation",
  "--preserve-symlinks",
  "--preserve-symlinks-main",
  "--throw-deprecation",
  "--trace-deprecation",
  "--trace-exit",
  "--trace-uncaught",
  "--trace-warnings",
  "--use-system-ca",
];

/**
 * Where the arguments node may take for its script are (`starts`): the first that is no option,
 * or the one after "--". The word after an option without "=" may be that option's value, unless
 * it is known to take none, so the next may be the script as well. None follows where node is given its program as a word.
 * `isByName`: it is given a name in package.json's scripts.
 */
const readsOf = (args: ReadonlyArray<string>) => {
  const starts: Array<number> = [];
  for (const [at, arg] of args.entries()) {
    if (EVAL.test(arg)) break;
    if (RUN.test(arg)) return { starts, isByName: true };
    if (arg === "--") {
      starts.push(at + 1);
      break;
    }
    // "node inspect a.js" runs a.js.
    if (arg.startsWith("-") || arg === "inspect") continue;
    starts.push(at);
    const before = args[at - 1];
    const mayBeValue = before?.startsWith("-") === true && !before.includes("=");
    if (!mayBeValue || VALUELESS.includes(before)) break;
  }
  return { starts, isByName: false };
};

/** What Vite+ does by itself: no script of package.json, and no program from elsewhere. */
const VP_PLAIN = new Set(["check", "lint", "fmt", "build", "pack"]);
const OWN_REPORT = /^--(?:no-)?(?:reporters?|output-?file|merge-?reports)(?:[.=]|$)/i;

/**
 * How the runner reads a node command that may run vitest (deps-store.md §10-3, §10-4): with
 * every test skipped vitest still exits 0, so a run of it is observed. `at` is where the runner's
 * own reporter goes. Its script comes first and its mode is `run`; a command that goes by a name
 * in package.json, which an AI may have rewritten, is refused, and so is a reporter of its own.
 */
export const vitestMode = (
  args: ReadonlyArray<string>,
):
  | { readonly mode: "plain" }
  | { readonly mode: "test"; readonly at: number }
  | { readonly mode: "refused"; readonly why: string } => {
  const refused = (why: string) => ({ mode: "refused" as const, why });
  const scripts = args.map((arg) => posix.normalize(arg));
  const { starts, isByName } = readsOf(args);
  if (isByName) return refused("node may not run a script of package.json in a check");
  const found = starts.find((at) => {
    const script = scripts[at] ?? "";
    return VITEST_SCRIPT.test(script) || VP_SCRIPT.test(script);
  });
  if (found === undefined) return { mode: "plain" };
  if (found > 0) return refused(`'${args[found]}' must be given first`);
  const vp = VP_SCRIPT.exec(scripts[0]!)?.[1];
  if (vp !== undefined) {
    const command = args[1];
    if (vp === "vp" && command !== undefined && VP_PLAIN.has(command)) return { mode: "plain" };
    if (vp !== "vp" || command !== "test") {
      return refused(`'${[vp, command ?? ""].join(" ").trim()}' is not a command a check may run`);
    }
  }
  const at = vp === undefined ? 1 : 2;
  if (args[at] !== "run") return refused("vitest's mode must be 'run', given first");
  const own = args.find((arg) => OWN_REPORT.test(arg));
  return own === undefined
    ? { mode: "test", at: at + 1 }
    : refused(`the runner sets vitest's reporters and their files ('${own}')`);
};

/**
 * How the runner reads what bun is given in a check: its own tests, which are observed and which no
 * script of a package.json can stand for, or a file; never a name that those scripts give a
 * meaning. Bun looks for any name there that does not begin as these do, "scripts/a.mjs" too, once
 * the file is gone.
 */
export const bunMode = (
  args: ReadonlyArray<string>,
): { readonly mode: "test" | "plain" } | { readonly mode: "refused"; readonly why: string } => {
  const [first = ""] = args;
  if (first === "test") {
    const own = args.find((arg) => arg.startsWith("--reporter"));
    return own === undefined
      ? { mode: "test" }
      : { mode: "refused", why: `the runner sets bun test's reporters and their file ('${own}')` };
  }
  if (/^(?:\.?\/)/.test(first)) return { mode: "plain" };
  return {
    mode: "refused",
    why: `bun may only run test, or a file named from ./ or /, in a check, not '${first}'`,
  };
};

type CheckResult =
  | { readonly _tag: "exited"; readonly port: string }
  | { readonly _tag: "failed"; readonly failure: FailureKind };

/**
 * The port of an exit code (its own, else `default`); a timeout as such; a box killed or
 * out of memory, or a command ended by a signal (bwrap exits 128 + n; a code above 128
 * the map does not name itself), as a crash; a code nothing declares as
 * `check_unmapped_exit`. When the check's test runner was observed (`observed`), a pass
 * it does not count a passed test for (none, all skipped or todo, no summary; REPORT
 * 3b-4) is the failure `check_inconclusive`, whatever the map declares (audit B3).
 */
export const checkOutcome = (
  map: Readonly<Record<string, string>>,
  exit: BoxExit,
  observed?: { readonly passed: number | undefined },
): CheckResult => {
  if (exit.reason === "timeout") return { _tag: "failed", failure: "timeout" };
  if (exit.reason !== "exited" || exit.code === null) return { _tag: "failed", failure: "crash" };
  const own = Object.hasOwn(map, String(exit.code)) ? map[String(exit.code)] : undefined;
  if (own === undefined && exit.code > 128) return { _tag: "failed", failure: "crash" };
  const port = own ?? (Object.hasOwn(map, "default") ? map["default"] : undefined);
  if (port === undefined) return { _tag: "failed", failure: "check_unmapped_exit" };
  if (port === "pass" && observed !== undefined && !(observed.passed! > 0)) {
    return { _tag: "failed", failure: "check_inconclusive" };
  }
  return { _tag: "exited", port };
};
