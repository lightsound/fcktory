import { dirname, join } from "node:path/posix";
import {
  runErrorDetail,
  tailRun,
  type AgentReport,
  type MutationJsonReport,
  type Outcome,
  type Run,
} from "./verify-mutation.ts";

/*
 * Mutation testing in groups of sources. mutator 0.5.9 writes the record of a run as one string,
 * and one over 512 MB (V8's limit) throws after the last mutant, with every verdict lost. Nearly
 * all of it is, for each mutant, the names of the changed tests that reach it; in the full report,
 * of all that do. Pure.
 */

/**
 * The most source bytes to a group, as `groupSources` weighs them. There are about 30 mutants to
 * a KB, and each took up to 216 KB of the record (70 to 160 on average) in the safety core with
 * half of the tests changed (2026-12-24): about 1,500 mutants and 100 to 240 MB.
 */
export const DIFF_GROUP_BYTES = 50_000;
/** A source outside the core is reached by far fewer tests. */
const OUTSIDE_CORE = 0.2;
/** Sizes are rounded up to this, so that a small edit seldom moves a source to another group. */
const STEP = 2048;

interface Source {
  readonly path: string;
  readonly bytes: number;
  readonly isCore: boolean;
}

/**
 * `sources` in groups, by path, each as full as `limit` lets it be; one over it stands alone.
 * `share`: the part of the tests whose names the record may hold. The same input gives the same
 * groups, for mutator keeps a cache to each `--include` list.
 */
export const groupSources = (
  sources: ReadonlyArray<Source>,
  limit: number,
  share = 1,
): ReadonlyArray<ReadonlyArray<string>> => {
  const groups: Array<Array<string>> = [];
  let room = 0;
  for (const { path, bytes, isCore } of sources.toSorted((a, b) => (a.path < b.path ? -1 : 1))) {
    const weight = Math.ceil(bytes / STEP) * STEP * (isCore ? 1 : OUTSIDE_CORE) * share;
    if (groups.length === 0 || weight > room) {
      groups.push([]);
      room = limit;
    }
    groups.at(-1)!.push(path);
    room -= weight;
  }
  return groups;
};

/**
 * The parts of a cold run (mutator's `--shard`, which divides the mutants evenly): each holds about
 * 5,400 of the safety core's and a record of about 100 MB (2026-12-25). `share` is the one part that
 * this copy of the tree runs, when four copies run them side by side (scripts/rented).
 */
export const coldShards = (share: string | undefined): ReadonlyArray<string> => {
  const all = ["1/4", "2/4", "3/4", "4/4"];
  if (share === undefined) return all;
  if (!all.includes(share))
    throw new Error(`VERIFY_COLD_SHARE: "${share}" is no share, 1/4 to 4/4`);
  return [share];
};

/**
 * mutator's arguments for one shard of the sources that `globs` name. It keeps a record to each
 * `--include` list: a list of the files themselves would lose it with every file added.
 */
export const coldArgs = (
  globs: ReadonlyArray<string>,
  shard: string,
  reportDir: string,
): ReadonlyArray<string> => [
  "--runner",
  "vitest",
  "--full-dry-run",
  "--shard",
  shard,
  "-j",
  "8",
  "--max-workers",
  "8",
  ...globs.flatMap((glob) => ["--include", glob]),
  "--reporter",
  "json",
  "--report-dir",
  reportDir,
];

/** One report of the shards': a file's mutants are divided among them. */
export const mergeMutationReports = (
  reports: ReadonlyArray<MutationJsonReport>,
): MutationJsonReport => {
  const files: Record<string, MutationJsonReport["files"][string]> = {};
  for (const [path, { mutants }] of reports.flatMap(({ files }) => Object.entries(files)))
    files[path] = { mutants: [...(files[path]?.mutants ?? []), ...mutants] };
  return { files };
};

/**
 * The part of `tests` (path to text; helpers too), by size, that `changed` touches: test files
 * that are changed, or that import what is, over any number of steps. In eighths, rounded up, for
 * the groups to stay the same from one small change to the next.
 */
export const changedShare = (
  tests: ReadonlyMap<string, string>,
  changed: ReadonlySet<string>,
): number => {
  const importers = new Map<string, Array<string>>();
  for (const [path, text] of tests)
    for (const [, to] of text.matchAll(/["'](\.{1,2}\/[^"'\n]+)["']/g)) {
      const target = join(dirname(path), to!);
      importers.set(target, [...(importers.get(target) ?? []), path]);
    }
  const reached = new Set(changed);
  for (const path of reached)
    for (const importer of importers.get(path) ?? []) reached.add(importer);
  let all = 0;
  let touched = 0;
  for (const [path, text] of tests) {
    if (!path.endsWith(".test.ts")) continue;
    all += text.length;
    if (reached.has(path)) touched += text.length;
  }
  return all === 0 ? 1 : Math.ceil((touched / all) * 8) / 8;
};

/** What the run of one group came to: `value`, or why there is none. */
type GroupRun<A> =
  | { readonly sources: ReadonlyArray<string>; readonly value: A }
  | { readonly sources: ReadonlyArray<string>; readonly failure: string };

/** Runs the groups in turn. One that fails, or throws, takes nothing from the others. */
export const runGroups = <A extends object>(
  groups: ReadonlyArray<ReadonlyArray<string>>,
  run: (sources: ReadonlyArray<string>) => A | Outcome,
  log: (line: string) => void,
): ReadonlyArray<GroupRun<A>> =>
  groups.map((sources, i) => {
    let result: GroupRun<A>;
    try {
      const value = run(sources);
      result = "ok" in value ? { sources, failure: value.detail } : { sources, value };
    } catch (error) {
      result = { sources, failure: error instanceof Error ? error.message : String(error) };
    }
    if (groups.length > 1)
      log(
        `  group ${i + 1}/${groups.length} (${sources.length} sources from ${sources[0]}): ${"failure" in result ? `FAILED: ${result.failure}` : "done"}`,
      );
    return result;
  });

/** What broke, for a gate to fail by: a group with no result, or whose mutator gave no 0. */
export const brokenRuns = (
  runs: ReadonlyArray<GroupRun<{ readonly run: Run }>>,
): string | undefined => {
  const broken = runs.flatMap((one, i) => {
    const name =
      runs.length === 1 ? "" : `group ${i + 1}/${runs.length} (${one.sources.join(", ")}): `;
    if ("failure" in one) return [`${name}${one.failure}`];
    const { run } = one.value;
    const why =
      runErrorDetail(run, "mutator") ??
      (run.status === 0 ? undefined : `mutator exited ${run.status}`);
    return why === undefined ? [] : [`${name}${why}\n${tailRun(run)}`];
  });
  return broken.length === 0 ? undefined : broken.join("\n");
};

/** What one run of the diff gate gave. */
export interface DiffRun {
  readonly run: Run;
  readonly report: AgentReport;
  readonly rawJson: string;
}
type DiffRuns = ReadonlyArray<GroupRun<DiffRun>>;

/** What a warning is about: a command holds names of directories made for one run of the test. */
const aboutOf = (warning: unknown): string =>
  JSON.stringify(warning, (key, value: unknown) =>
    key === "command" || key === "message" ? undefined : value,
  );

/** The reports of runs that share no source as one: every count summed, no warning told again. */
export const mergeAgentReports = (
  runs: DiffRuns,
): Pick<AgentReport, "counts" | "gaps" | "warnings"> => {
  const reports = runs.flatMap((one) => ("value" in one ? [one.value.report] : []));
  const counts: Record<string, number> = {};
  for (const report of reports)
    for (const [status, n] of Object.entries(report.counts))
      counts[status] = (counts[status] ?? 0) + n;
  const warnings = new Map<string, ReadonlyArray<unknown>>();
  for (const report of reports) {
    const own = Map.groupBy(report.warnings, aboutOf);
    for (const [about, ones] of own)
      if (ones.length > (warnings.get(about)?.length ?? 0)) warnings.set(about, ones);
  }
  return {
    counts,
    gaps: reports.flatMap((report) => report.gaps),
    warnings: [...warnings.values()].flat(),
  };
};

/**
 * Statuses that fail the diff gate: undetected mutants, and test workers that broke.
 * Timeout is not among them: a mutant that hangs the tests changed behaviour the tests
 * noticed, so it counts as detected (as in the full gate and in Stryker), after
 * mutator has re-run it with three times the budget.
 */
const DIFF_FAILURES = ["Survived", "NoCoverage", "RuntimeError"] as const;

const countOf = ({ counts }: Pick<AgentReport, "counts">, status: string): number =>
  counts[status] ?? 0;

/**
 * The runs with crashed test workers, which mutator advises re-running once to confirm; none
 * where anything else fails the gate anyway.
 */
export const unstableRuns = (runs: DiffRuns): ReadonlySet<GroupRun<DiffRun>> => {
  const all = mergeAgentReports(runs);
  const isLost =
    all.gaps.length > 0 ||
    countOf(all, "Survived") + countOf(all, "NoCoverage") > 0 ||
    runs.some(
      (one) => "failure" in one || (one.value.run.status !== 0 && one.value.run.status !== 2),
    );
  return new Set(
    isLost
      ? []
      : runs.filter((one) => "value" in one && countOf(one.value.report, "RuntimeError") > 0),
  );
};

/** The diff gate by `runs`, one or more; `before`: what they gave before some were re-run. */
export const judgeDiff = (runs: DiffRuns, subject: string, before?: DiffRuns): Outcome => {
  const report = mergeAgentReports(runs);
  const failures = DIFF_FAILURES.map((status) => [status, countOf(report, status)] as const);
  const first = before === undefined ? undefined : mergeAgentReports(before);
  const note = `${runs.length === 1 ? "" : ` in ${runs.length} groups`}${
    first === undefined
      ? ""
      : ` (re-ran once after ${DIFF_FAILURES.map((status) => `${status} ${countOf(first, status)}`).join(", ")})`
  }`;
  const broken = brokenRuns(runs);
  if (broken !== undefined || failures.some(([, n]) => n > 0) || report.gaps.length > 0) {
    if (runs.every((one) => "failure" in one)) return { ok: false, detail: broken! };
    return {
      ok: false,
      detail: [
        `${failures.map(([status, n]) => `${status} ${n}`).join(", ")}${note} (${JSON.stringify(report.counts)})`,
        ...report.gaps.map((gap) => `${gap.file}:${gap.line} ${gap.gap}`),
        ...report.warnings.map((warning) => `warning ${JSON.stringify(warning)}`),
        ...(broken === undefined ? [] : [broken]),
      ].join("\n"),
    };
  }
  const timeouts = countOf(report, "Timeout");
  const kinds = report.warnings.map((warning) => (warning as { kind?: string }).kind ?? "?");
  return {
    ok: true,
    detail: `${subject}, 0 gaps${note} (${JSON.stringify(report.counts)})${timeouts > 0 ? `; Timeout ${timeouts} (counted as detected)` : ""}${kinds.length > 0 ? `; ${kinds.length} warnings: ${kinds.join(", ")}` : ""}`,
  };
};

/** `report` with only what the cold summary reads: the names of the tests would fill the memory. */
export const slimMutationReport = ({ files }: MutationJsonReport): MutationJsonReport => ({
  files: Object.fromEntries(
    Object.entries(files).map(([path, { mutants }]) => [
      path,
      {
        mutants: mutants.map((mutant) => {
          if (typeof mutant !== "object" || mutant === null) return mutant;
          const {
            killedBy: _k,
            coveredBy: _c,
            ...rest
          } = mutant as typeof mutant & {
            readonly killedBy?: unknown;
            readonly coveredBy?: unknown;
          };
          return rest;
        }),
      },
    ]),
  ),
});
