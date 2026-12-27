/*
 * Runs the tla-ts models (a development tool, not a quality gate: docs/design/m2-contract.md §4).
 * The model must pass with every rule on; with each rule switched off alone, the checker must
 * find a counterexample to the property that rule protects.
 *
 *   node scripts/check-models.ts [model]   (a part of a model's file name; all by default)
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = join(dirname(fileURLToPath(import.meta.url)), "..", "models");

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

const tla = (file: string) => {
  const started = performance.now();
  const run = spawnSync("npx", ["tla", file, "-noTE"], {
    cwd: dirname(file),
    encoding: "utf8",
    timeout: 60_000,
  });
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  const out = `${run.stdout}${run.stderr}`;
  const violated = /(?:Invariant|Temporal property) (\w+) (?:is|was) violated/.exec(out)?.[1];
  // Progress lines also count states found so far; the last count is the whole space.
  const states = [...out.matchAll(/(\d+) distinct states found/g)].at(-1)?.[1] ?? "?";
  const steps = out.match(/^State \d+:/gm)?.length ?? 0;
  return { code: run.status, seconds, violated, states, steps, out };
};

let failed = false;
const check = (model: string, mutants: Mutants) => {
  if (!model.includes(process.argv[2] ?? "")) return;
  console.log(model);
  const source = readFileSync(join(HERE, model), "utf8");
  mkdirSync(OUT, { recursive: true });

  const base = tla(join(HERE, model));
  console.log(`all rules: exit ${base.code}, ${base.states} states, ${base.seconds}s`);
  if (base.code !== 0 || !(Number(base.states) > 0 && Number(base.states) <= 10_000)) {
    failed = true;
    console.log(base.out);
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
      `without ${rule}: ${result.violated ?? "no violation"} in ${result.steps} states of trace, ` +
        `exit ${result.code}, ${result.seconds}s${ok ? "" : ` (expected ${breaks ?? "a pass"})`}`,
    );
  }
};
check("run-writers.tla.ts", writers);
check("m3-gate-ship.tla.ts", gateShip);
check("m4-parallel.tla.ts", parallel);
check("m4-quota.tla.ts", quota);
process.exitCode = failed ? 1 : 0;
