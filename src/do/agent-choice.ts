import { candidatesOf } from "../spec/spec-parts.ts";
import type { Cast, RoleBinding } from "../ir/types.ts";
import { inline, oneLine } from "../surface/name.ts";
import type { AgentCli, AgentsReport } from "./agents.ts";
import type { Recipe } from "./kit.ts";
import { beforeRoundsOf, customStepsOf, roundsOf, type NumberedStepItem } from "./recipe.ts";
import { defaultAgents, type DoSettingsSources, type ResolvedDoSettings } from "./settings.ts";

/*
 * What `fcktory do` makes of the AIs there are: another standard AI in the place of one that
 * cannot be used, and a word on each AI somebody wrote, which is never replaced. Pure.
 */

type AgentRole = keyof ResolvedDoSettings["agents"];

interface Used {
  readonly label: string;
  readonly binding: RoleBinding;
}

interface Chosen {
  readonly settings: ResolvedDoSettings;
  readonly sources: DoSettingsSources;
}

/** What the owner calls each CLI's AI. */
export const CLI_NAME: Readonly<Record<AgentCli, string>> = {
  claude: "Claude",
  codex: "Codex",
  agy: "Gemini",
};

const ROLE_LABEL: Readonly<Record<AgentRole, string>> = {
  implement: "実装",
  testAuthor: "テストを先に作る",
  investigate: "調査",
  review: "審査",
  verify: "指摘の確かめ",
  check: "根拠の確認",
  judge: "承認の判断",
};
const ROLES = Object.keys(ROLE_LABEL) as ReadonlyArray<AgentRole>;

const reportOf = (report: AgentsReport, cli: RoleBinding["cli"]) =>
  cli === "devin" ? undefined : report[cli];

/** A CLI that could not be asked may well work: only one known not to is passed over. */
const isUsable = (report: AgentsReport) => (cli: RoleBinding["cli"]) =>
  reportOf(report, cli)?.status !== "unavailable";

/** `loaded` with each AI that nobody wrote chosen out of those that can be used. */
export const withUsableDefaults = <T extends Chosen>(loaded: T, report: AgentsReport): T => {
  const usable = defaultAgents(isUsable(report));
  const { agents } = loaded.settings;
  const ownOr = <K extends AgentRole>(role: K): ResolvedDoSettings["agents"][K] =>
    loaded.sources.agents[role] === "default" ? usable[role] : agents[role];
  return {
    ...loaded,
    settings: {
      ...loaded.settings,
      agents: {
        implement: ownOr("implement"),
        testAuthor: ownOr("testAuthor"),
        investigate: ownOr("investigate"),
        review: ownOr("review"),
        verify: ownOr("verify"),
        check: ownOr("check"),
        judge: ownOr("judge"),
      },
    },
  };
};

/** One line for each change of the standard AIs among `roles`, for the owner. */
export const defaultNotes = (
  { settings, sources }: Chosen,
  report: AgentsReport,
  roles: ReadonlyArray<AgentRole> = ROLES,
): ReadonlyArray<string> => {
  const standard = defaultAgents(() => true);
  const usable = isUsable(report);
  const namesOf = (clis: ReadonlyArray<RoleBinding["cli"]>) =>
    [...new Set(clis)].map((cli) => (cli === "devin" ? cli : CLI_NAME[cli])).join("・");
  const changes = new Map<string, Array<string>>();
  for (const role of ROLES) {
    if (!roles.includes(role) || sources.agents[role] !== "default") continue;
    const missing = [standard[role]].flat().filter(({ cli }) => !usable(cli));
    const now = [settings.agents[role]].flat();
    if (missing.length === 0 || now.some(({ cli }) => !usable(cli))) continue;
    const change = `標準の ${namesOf(missing.map(({ cli }) => cli))} が使えないため、${namesOf(now.map(({ cli }) => cli))} を使います`;
    changes.set(change, [...(changes.get(change) ?? []), ROLE_LABEL[role]]);
  }
  return [...changes].map(([change, labels]) => `${change}（${labels.join("・")}）`);
};

/** The AIs of a spec's cast, each with the setting it comes from (none: the workflow's step). */
export const rolesOfCast = (
  cast: Cast,
  recipe: Recipe,
): ReadonlyArray<Used & { readonly role?: AgentRole }> => {
  const steps = new Map(customStepsOf(recipe).map((step) => [`@step_${step.id}`, step]));
  const named: Readonly<Record<string, AgentRole>> = {
    "@dev": "implement",
    "@test_author": "testAuthor",
    "@investigate": "investigate",
    "@reviewer": "review",
    "@verifier": "verify",
    "@check": "check",
    "@judge": "judge",
  };
  return Object.entries(cast).flatMap(([name, binding]): ReturnType<typeof rolesOfCast> => {
    const step = steps.get(name);
    if (step !== undefined) {
      const role = step.access === "write" ? "implement" : "check";
      return [{ label: oneLine(step.label), binding, ...(step.agent ? {} : { role }) }];
    }
    const [, base = name, nth] = /^(@reviewer|@verifier)_(\d+)$/.exec(name) ?? [];
    const role = named[base];
    if (role === undefined) return [];
    return [{ label: `${ROLE_LABEL[role]}${nth === undefined ? "" : ` ${nth}`}`, binding, role }];
  });
};

/** The settings that the steps which run may take their AI from. */
export const rolesOfSteps = (steps: ReadonlyArray<NumberedStepItem>): ReadonlyArray<AgentRole> =>
  steps.flatMap((step): ReadonlyArray<AgentRole> => {
    if (!step.active) return [];
    switch (step.kind) {
      case "testFirst":
        return ["testAuthor"];
      case "review":
        return ["review", "verify"];
      case "ai":
        return step.raw.agent === undefined
          ? [step.raw.access === "write" ? "implement" : "check"]
          : [];
      case "implement":
      case "investigate":
      case "check":
      case "judge":
        return [step.kind];
      default:
        return [];
    }
  });

/** The AIs a workflow names itself. */
export const agentsOfRecipe = (recipe: Recipe): ReadonlyArray<Used> => {
  const steps = [...beforeRoundsOf(recipe), ...roundsOf(recipe)];
  const one = (label: string, binding: RoleBinding | undefined): ReadonlyArray<Used> =>
    binding === undefined ? [] : [{ label, binding }];
  return [
    ...steps.flatMap((step): ReadonlyArray<Used> => {
      switch (step.step) {
        case "testFirst":
          return one(ROLE_LABEL.testAuthor, step.agent);
        case "implement":
        case "investigate":
        case "check":
          return one(ROLE_LABEL[step.step], step.agent);
        case "ai":
          return one(oneLine(step.label), step.agent);
        case "review":
          return [
            ...(step.agents ?? []).map((binding) => ({ label: ROLE_LABEL.review, binding })),
            ...(step.verify ?? []).map((binding) => ({ label: ROLE_LABEL.verify, binding })),
          ];
        default:
          return [];
      }
    }),
    ...one(ROLE_LABEL.judge, recipe.judge?.agent),
  ];
};

/**
 * What is wrong with the AIs `used`, their fallbacks too: `refusals` for a CLI that cannot be
 * used, `warnings` for one that could not be asked, and for a name or an effort that its list
 * has not.
 */
export const agentIssues = (
  report: AgentsReport,
  used: ReadonlyArray<Used>,
): { readonly refusals: ReadonlyArray<string>; readonly warnings: ReadonlyArray<string> } => {
  const refusals = new Set<string>();
  const warnings = new Set<string>();
  for (const { label, binding } of used)
    candidatesOf(binding).forEach(({ cli, model, effort }, i) => {
      const found = reportOf(report, cli);
      if (cli === "devin" || found === undefined) return;
      const name = CLI_NAME[cli];
      const who = `${label}${i === 0 ? "" : "（枠切れのときの代わり）"}: ${name} / ${inline(model)}`;
      if (found.status === "unavailable")
        refusals.add(
          `${who} は使えません。理由: ${found.reason ?? "不明"}。直し方: ${found.fix ?? "不明"}`,
        );
      else if (found.status === "unknown")
        warnings.add(
          `${name} が使えるかは調べられませんでした（${found.reason ?? "不明"}）。使えるものとして進めます。`,
        );
      else if (found.models !== undefined && found.modelsUnverified !== true) {
        const listed = found.models.find((one) => one.model === model);
        if (listed === undefined) warnings.add(`${who} は、${name} のモデルの一覧にありません。`);
        else if (effort !== undefined && !listed.efforts.includes(effort))
          warnings.add(
            `${who} では effort ${inline(effort)} を選べません（${listed.efforts.length === 0 ? "effort を選べないモデルです" : `選べるもの: ${listed.efforts.map(inline).join(", ")}`}）。`,
          );
      }
    });
  return { refusals: [...refusals], warnings: [...warnings] };
};
