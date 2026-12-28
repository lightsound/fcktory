/*
 * Runs the tla-ts models (a development tool, not a quality gate: docs/design/m2-contract.md §4).
 * The model must pass with every rule on; with each rule switched off alone, the checker must
 * find a counterexample to the property that rule protects.
 *
 *   node scripts/check-models.ts [model...]       each a part of a model's file name; all by default
 *   node scripts/check-models.ts --changed <base>  the models that a change since the base can reach:
 *                                                  their own file, or code of ours that they read
 *   node scripts/check-models.ts --list ...        names the models that would be checked, and stops
 *
 * It fails when a check has no answer in time (CHECK_MODELS_SECONDS, 300 by default), and when
 * asked for a model that is not there: nothing checked is not a pass.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { modelsFor, named, reads } from "./models-plan.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HERE = join(ROOT, "models");

const OUT = join(HERE, ".out");

/** Each rule, and the property its removal must break (none: a variant that must pass too). */
type Mutants = ReadonlyArray<readonly [rule: string, breaks: string | undefined]>;
const writers: Mutants = [
  ["logDecides", "sealedWorkKept"],
  ["refoldOnRefusal", "noCrashOnRefusal"],
  ["closeRowWithNode", "noRevival"],
  ["gateBarrier", "noNodeEventRefusedAtGate"],
  ["shadowIssuesNoProof", "shipNeedsMainProof"],
  ["verdictReadsSource", "shipNeedsLatestApproval"],
  ["shadowEnds", "isRunning"],
  ["terminalGuard", "atMostOneTerminal"],
];

const gateShip: Mutants = [
  ["finalGate", "finalDecisionRespected"],
  ["matchGate", "currentCard"],
  ["expireApproval", "noCarryOver"],
  ["matchSource", "sourceMatches"],
  ["requireApproval", "hasApproval"],
  ["requireProof", "checkedTree"],
  ["recheckCancel", "noLateDispatch"],
  ["upsertPR", "singlePR"],
  ["terminalGuard", "cancellationFinal"],
];

const parallel: Mutants = [
  ["cancelWithJoin", "joinSettles"],
  ["refuseLate", "noComeback"],
  ["gateBarrier", "gateAlone"],
  ["resumeFromLog", "startedOnce"],
  ["cutTriesAnew", "startedOnce"],
  ["gated", undefined],
];

const quota: Mutants = [
  ["resumeFromLog", "startedOnce"],
  ["cutTriesAnew", "startedOnce"],
  ["missWhenSettled", "missesBesideAnswer"],
  ["missOnRecord", "missedStays"],
];

/** The checker itself: through `npx`, a check cut short would go on without us. */
const CLI = join(dirname(fileURLToPath(import.meta.resolve("tla/package.json"))), "dist", "cli.js");

const SECONDS = Number(process.env["CHECK_MODELS_SECONDS"] ?? 300);

/*
 * The checker refuses a program too large for Node's heap, and a model that walks the real
 * `decide` (with effect behind it) is past what a machine with little memory gives by default
 * (2240 MB refused m4-parallel, 2026-12-28). The same heap everywhere, so that the answer does
 * not depend on the machine.
 */
const HEAP = "--max-old-space-size=4096";

const tla = (file: string) => {
  const started = performance.now();
  const run = spawnSync(process.execPath, [HEAP, CLI, file, "-noTE"], {
    cwd: dirname(file),
    encoding: "utf8",
    timeout: SECONDS * 1000,
    killSignal: "SIGKILL",
    maxBuffer: 256 * 1024 * 1024,
  });
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  const out = `${run.stdout}${run.stderr}`;
  const violated = /(?:Invariant|Temporal property) (\w+) (?:is|was) violated/.exec(out)?.[1];
  // Progress lines also count states found so far; the last count is the whole space.
  const states = [...out.matchAll(/(\d+) distinct states found/g)].at(-1)?.[1] ?? "?";
  const steps = out.match(/^State \d+:/gm)?.length ?? 0;
  // No exit code: the check was cut short (or could not start), and says nothing either way.
  const undecided = run.status === null;
  return { code: run.status, seconds, violated, states, steps, out, undecided };
};

let failed = false;
const check = (model: string, mutants: Mutants) => {
  console.log(model);
  const source = readFileSync(join(HERE, model), "utf8");
  mkdirSync(OUT, { recursive: true });

  const base = tla(join(HERE, model));
  if (base.undecided) {
    failed = true;
    console.log(`all rules: undecided (no answer in ${SECONDS}s), ${base.states} states so far`);
  } else {
    console.log(`all rules: exit ${base.code}, ${base.states} states, ${base.seconds}s`);
    if (base.code !== 0 || !(Number(base.states) > 0 && Number(base.states) <= 10_000)) {
      failed = true;
      console.log(base.out);
    }
  }

  for (const [rule, breaks] of mutants) {
    const line = `  ${rule}: true,`;
    if (!source.includes(line)) throw new Error(`no '${line}' in ${model}`);
    const file = join(OUT, `${model.split(".")[0]}-without-${rule}.tla.ts`);
    // The copy sits one folder deeper than the model, which may import src/.
    writeFileSync(
      file,
      source.replace(line, `  ${rule}: false,`).replaceAll('from "../src/', 'from "../../src/'),
    );
    const result = tla(file);
    const ok =
      breaks === undefined
        ? result.code === 0 && Number(result.states) > 0
        : result.violated === breaks && result.code !== 0 && result.steps > 0;
    failed ||= !ok;
    console.log(
      result.undecided
        ? `without ${rule}: undecided (no answer in ${SECONDS}s; expected ${breaks ?? "a pass"})`
        : `without ${rule}: ${result.violated ?? "no violation"} in ${result.steps} states of trace, ` +
            `exit ${result.code}, ${result.seconds}s${ok ? "" : ` (expected ${breaks ?? "a pass"})`}`,
    );
  }
};

const MODELS: Readonly<Record<string, Mutants>> = {
  "run-writers.tla.ts": writers,
  "m3-gate-ship.tla.ts": gateShip,
  "m4-parallel.tla.ts": parallel,
  "m4-quota.tla.ts": quota,
};

const stop = (why: string): never => {
  console.error(why);
  process.exit(1);
};

/** The models that a change since `base` can reach. */
const changedSince = (base: string): ReadonlyArray<string> => {
  const diff = spawnSync("git", ["diff", "--name-only", base], { cwd: ROOT, encoding: "utf8" });
  if (diff.status !== 0) stop(`git diff --name-only ${base}: ${diff.stderr.trim()}`);
  const read = (path: string) =>
    existsSync(join(ROOT, path)) ? readFileSync(join(ROOT, path), "utf8") : undefined;
  const closures = Object.fromEntries(
    Object.keys(MODELS).map((model) => [model, reads(`models/${model}`, read)]),
  );
  return modelsFor(diff.stdout.split("\n").filter(Boolean), closures);
};

const list = process.argv.includes("--list");
const args = process.argv.slice(2).filter((arg) => arg !== "--list");
let models: ReadonlyArray<string>;
if (args[0] === "--changed") {
  const base = args[1] ?? stop("--changed needs a base");
  models = changedSince(base);
  if (models.length === 0) {
    console.log(`no model, and nothing a model reads, has changed since ${base}: none checked`);
  }
} else {
  const asked = named(args, Object.keys(MODELS));
  models =
    "unknown" in asked
      ? stop(asked.unknown.map((part) => `no model is named '${part}'`).join("\n"))
      : asked.models;
}
// With no model there is nothing to name: the line above has said why.
if (list && models.length > 0) console.log(models.join("\n"));
else if (!list) for (const model of models) check(model, MODELS[model] ?? []);
process.exitCode = failed ? 1 : 0;
