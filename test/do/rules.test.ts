import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  mergeDoSettings,
  type LoadedDoSettings,
  type RepoSettings,
} from "../../src/do/settings.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
import { buildDoSummary } from "../../src/do/summary.ts";
import type { DoRequest } from "../../src/do/request.ts";

/* Which files hold the repository's rules, from the repo's settings to the spec (repo-rules.md §3). */

const REQUEST: DoRequest = {
  request: "直して",
  flow: "implement",
  flowReason: "修正",
  criteria: ["直る"],
  start: { ask: false, reason: "小さい" },
};
const from = (repo: RepoSettings) => {
  const { settings, sources } = Effect.runSync(mergeDoSettings({ repo }));
  const spec = buildDoSpec(settings, REQUEST, "0".repeat(40));
  const loaded: LoadedDoSettings = {
    home: "/h",
    repoRoot: "/r",
    worktreeRoot: "/r",
    files: { global: { path: "/h/g", exists: false }, repo: { path: "/h/r", exists: true } },
    repoSnapshot: { exists: false },
    settings,
    sources,
  };
  const { text } = buildDoSummary({ loaded, request: REQUEST, warnings: [] });
  return { spec, line: text.split("\n").find((one) => one.startsWith("AI に渡すリポの決まり")) };
};

describe("the rules in fcktory do", () => {
  it("are the default files, unsaid in the spec, unless the repo's settings name others", () => {
    const { spec, line } = from({});
    expect(spec).not.toHaveProperty("rules");
    expect(line).toBe("AI に渡すリポの決まり: AGENTS.md, CLAUDE.md（あるもの） [標準]");
  });

  it("are the files the repo's settings name, in the spec and the summary", async () => {
    const { spec, line } = from({ rules: { files: ["AGENTS.md", "docs/RULES.md"] } });
    expect(spec.rules).toEqual({ files: ["AGENTS.md", "docs/RULES.md"] });
    expect((await Effect.runPromise(validateDoSpec(spec))).ruleFiles).toEqual(spec.rules!.files);
    expect(line).toBe("AI に渡すリポの決まり: AGENTS.md, docs/RULES.md [リポ]");
    expect(from({ rules: { files: [] } }).line).toBe(
      "AI に渡すリポの決まり: なし（渡さない） [リポ]",
    );
  });
});
