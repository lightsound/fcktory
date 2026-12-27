import { Console, Effect } from "effect";
import { Command, Flag } from "effect/cli";
import { CLI_NAME } from "../do/agent-choice.ts";
import { findAgents, type AgentCli, type AgentReport } from "../do/agents.ts";
import type { RoleBinding } from "../ir/types.ts";
import { inline, oneLine, shownJson } from "../surface/name.ts";
import { loadSettingsForFlow } from "./do-flow.ts";

/* `fcktory do agents`: which AIs this machine can run, and their models. */

const STATUS = {
  available: "使える",
  unavailable: "使えない",
  unknown: "調べられません",
} as const;

/** What an `agent` in a workflow or in the settings has besides its model and effort. */
const bindingOf = (cli: AgentCli): Omit<RoleBinding, "model"> => ({
  vendor: ({ claude: "anthropic", codex: "openai", agy: "google" } as const)[cli],
  cli,
  accountId: "default",
  authProfile: "subscription",
});

const showAgent = (found: AgentReport): ReadonlyArray<string> => [
  `${CLI_NAME[found.cli]}: ${STATUS[found.status]}${found.reason === undefined ? "" : `（${oneLine(found.reason)}）`}`,
  ...(found.fix === undefined ? [] : [`  直し方: ${oneLine(found.fix)}`]),
  ...(found.models ?? []).map(
    ({ model, efforts }) =>
      `  - ${inline(model)}${efforts.length === 0 ? "" : `（effort: ${efforts.map(inline).join(", ")}）`}`,
  ),
  ...(found.modelsNote === undefined ? [] : [`  ※ ${oneLine(found.modelsNote)}`]),
  ...(found.checkedAt === undefined ? [] : [`  調べた日時: ${found.checkedAt}`]),
];

export const agentsCommand = Command.make(
  "agents",
  {
    repo: Flag.String("repo").pipe(
      Flag.withDescription("Target repository directory (uses global settings outside git)"),
      Flag.optional,
    ),
    refresh: Flag.Boolean("refresh").pipe(
      Flag.withDescription("Ask the CLIs again instead of using what was found within a day"),
      Flag.withDefault(false),
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Emit machine-readable JSON output"),
      Flag.withDefault(false),
    ),
  },
  ({ repo, refresh, json }) =>
    Effect.gen(function* () {
      const { home, repoRoot, worktreeRoot, settings } = yield* loadSettingsForFlow(repo);
      const report = yield* findAgents({
        home,
        repoRoot,
        worktreeRoot,
        machine: settings.machine,
        mode: refresh ? "refresh" : "reuse",
      });
      const found = [report.claude, report.codex, report.agy];
      yield* Console.log(
        json
          ? shownJson(
              {
                agents: found.map((one) => ({
                  name: CLI_NAME[one.cli],
                  ...one,
                  agent: bindingOf(one.cli),
                })),
              },
              2,
            )
          : found.flatMap(showAgent).join("\n"),
      );
    }).pipe(Effect.withSpan("fcktory.cli.do.agents")),
).pipe(Command.withDescription("Show which AI CLIs can be used here, and their models"));
