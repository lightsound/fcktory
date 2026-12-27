import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { Effect } from "effect";
import { checkLogin } from "../../../src/do/cloud/login.ts";
import { onPrepared } from "../../support/cloud/prepared.ts";
import { cloudWorld } from "../../support/cloud/world.ts";

/**
 * A plan with Claude on the cloud machine (docs/design/cloud-vm.md §3-10), with a stand-in for claude
 * and for its login: the real ones are never used here.
 */

const TOKEN = `sk-ant-${"standin0".repeat(5)}`;
const OPUS = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "default",
  model: "claude-opus-5-6",
  authProfile: "subscription",
};
const CODEX = {
  vendor: "openai",
  cli: "codex",
  accountId: "default",
  model: "gpt-6-luna",
  authProfile: "subscription",
};
const ASKED = {
  request: "a.txt に何があるか調べる",
  flow: "investigate",
  flowReason: "調べるだけ",
  criteria: ["中身が分かる"],
  start: { ask: false, reason: "書き換えない" },
};
const OK = { type: "result", subtype: "success", is_error: false, result: "OK" };

const claudeWorld = async () => {
  const world = cloudWorld();
  const { at } = world;
  world.set("token", `${TOKEN}\n`);
  chmodSync(at("token"), 0o600);
  // In the box of a run it cannot write here, and says that the login is over.
  world.set(
    "claude",
    `#!/bin/bash
case " $* " in *" stream-json "*)
  echo '{"type":"result","subtype":"error_during_execution","is_error":true,"api_error_status":401}'
  exit 1 ;;
esac
{ echo "args $*"; echo "token $(cat <&3)"; env | sed 's/^/env /'; echo "home $(ls -A "$HOME")"; } >> ${at("claude-asked")}
cat ${at("claude-says")}
exit "$(cat ${at("claude-code")} 2>/dev/null || echo 0)"
`,
  );
  chmodSync(at("claude"), 0o755);
  world.set("claude-says", JSON.stringify(OK));
  world.set(
    "m/home/settings.json",
    JSON.stringify({ machine: { claude: at("claude"), tokenFile: at("token") } }),
  );
  await world.tests([]);
  const questions = () => world.lines("claude-asked").filter((line) => line.startsWith("args "));
  const plan = (more: object = {}) =>
    world.cloud("plan", "--json", "--request", world.request({ ...ASKED, ...more }));
  const planned = async (more: object = {}) => {
    const ended = await plan(more);
    expect(ended, ended.err).toMatchObject({ code: 0 });
    return JSON.parse(ended.out) as {
      readonly planId: string;
      readonly summary: string;
      readonly accounts: unknown;
    };
  };
  return { ...world, questions, plan, planned };
};

/** The process that was begun with these words, or 0. */
const processWith = (words: string) => {
  const said = execFileSync("ps", ["-axww", "-o", "pid=,args="], { encoding: "utf8" });
  return Number.parseInt(said.split("\n").find((line) => line.includes(words)) ?? "0", 10);
};

const test = it.extend<{ world: Awaited<ReturnType<typeof claudeWorld>> }>({
  // eslint-disable-next-line no-empty-pattern
  world: async ({}, use) => {
    const world = await claudeWorld();
    await use(world);
    await world.remove();
  },
});

onPrepared("a plan with Claude on the cloud machine", { timeout: 180_000 }, () => {
  test("is made there with what the owner wrote here, and nothing that nobody wrote", async ({
    world,
  }) => {
    await world.tests([], {
      agents: { investigate: OPUS },
      browser: false,
      notes: "of the repository",
      rounds: { auto: 3 },
      quota: { onMissing: "suspend" },
      protectedPaths: ["sub/**"],
    });
    world.set(
      "mac/home/settings.json",
      JSON.stringify({
        notes: "of the owner",
        testFirst: "never",
        machine: { claude: "/Users/x/claude", tokenFile: "/Users/x/token" },
      }),
    );
    const { accounts, summary } = await world.planned({ overrides: { rounds: { human: 2 } } });
    const [file] = readdirSync(world.at("m/home/repos"));
    expect(JSON.parse(readFileSync(world.at("m/home/repos", file!), "utf8"))).toEqual({
      visibility: "private",
      tests: [],
      agents: { investigate: OPUS },
      browser: false,
      testFirst: "never",
      notes: "of the owner\n\nof the repository",
      rounds: { auto: 3 },
      quota: { onMissing: "suspend" },
      protectedPaths: ["sub/**"],
    });
    expect(accounts).toEqual(["anthropic"]);
    // The standard AI for the check of what was found is another's.
    expect(summary).toMatch(/標準の .* が使えないため、Claude を使います/);
  });

  test.for([
    ["Codex", { agents: { investigate: CODEX } }, {}],
    ["Codex", { agents: { investigate: { ...OPUS, fallback: CODEX } } }, {}],
    [
      "Gemini",
      {},
      { agents: { check: { ...CODEX, vendor: "google", cli: "agy", model: "gemini-helium" } } },
    ],
    [
      "devin",
      {},
      { agents: { check: { ...CODEX, vendor: "cognition", cli: "devin", model: "devin-3" } } },
    ],
  ] as ReadonlyArray<[string, object, object]>)(
    "is not made with %s, which somebody wrote, and the owner is told why",
    async ([name, settings, overrides], { world }) => {
      await world.tests([], settings);
      const ended = await world.plan({ overrides });
      expect(ended.code).toBe(1);
      expect(ended.err).toContain(name);
      expect(ended.err).toContain("クラウドの機械では、まだ Claude");
      expect(readdirSync(world.at("m/cloud"))).toEqual([]);
      const kept = world.at("mac/home/cloud");
      const names = existsSync(kept) ? readdirSync(kept) : [];
      expect(names.filter((file) => file.startsWith("p-"))).toEqual([]);
    },
  );

  test.for([
    ["claude", {}, { claude: { mounts: [{ host: "/Users/x/claude" }] } }],
    [
      "/opt/homebrew/bin/fmt",
      { overrides: { fixes: [{ id: "f", label: "f", run: ["node", "/opt/homebrew/bin/fmt"] }] } },
      {},
    ],
    ["内蔵", { flow: "mine" }, {}],
    ["内蔵", { overrides: { defaultFlow: { investigate: "mine" } } }, {}],
    [
      "/opt/homebrew/bin/x.js",
      { testCandidates: [{ id: "own", command: ["node", "/opt/homebrew/bin/x.js"] }] },
      {},
    ],
  ] as ReadonlyArray<[string, object, object]>)(
    "is not sent with what is this Mac's: %s",
    async ([word, request, settings], { world }) => {
      await world.tests([], settings);
      const ended = await world.plan(request);
      expect(ended.code).toBe(1);
      expect(ended.err).toContain(word);
      expect(world.lines("asked")).toEqual([]);
    },
  );

  test("is started once its login was tried, which is asked again a day later or for another login", async ({
    world,
  }) => {
    const { planId } = await world.planned();
    expect(world.questions()).toEqual([]);
    // As far as the login is concerned it would start.
    world.set("systemd-fails");
    const start = () => world.cloud("start", planId);
    expect((await start()).err).toContain("systemd");
    const seen = world.lines("claude-asked").join("\n");
    expect(world.questions()).toHaveLength(1);
    // Neither its arguments nor its environment have the token.
    expect(seen.split(TOKEN)).toHaveLength(2);
    expect(seen).toContain(`token ${TOKEN}`);
    expect(seen).not.toContain("env CLAUDE_CODE_OAUTH_TOKEN=");
    expect((await start()).err).toContain("systemd");
    expect(world.questions()).toHaveLength(1);

    const kept = world.at("m/home/claude-login.json");
    const saved = JSON.parse(readFileSync(kept, "utf8")) as { readonly at: number };
    expect(JSON.stringify(saved)).not.toContain(TOKEN);
    writeFileSync(kept, JSON.stringify({ ...saved, at: saved.at - 24 * 3_600_000 }));
    expect((await start()).err).toContain("systemd");
    expect(world.questions()).toHaveLength(2);

    world.set("token", `${TOKEN}2\n`);
    expect((await start()).err).toContain("systemd");
    expect(world.questions()).toHaveLength(3);
    expect(readFileSync(world.at("token"), "utf8")).toBe(`${TOKEN}2\n`);
  });

  test.for([
    ["is over", { is_error: true, api_error_status: 401 }, "scripts/cloud/login.sh"],
    ["is refused", { is_error: true, api_error_status: 403 }, "のログインが切れています"],
    ["cannot be tried", { is_error: true, api_error_status: 529 }, "確かめられませんでした"],
    ["is not answered for", undefined, "確かめられませんでした"],
    ["is said to be good by one that fails", {}, "確かめられませんでした"],
  ] as ReadonlyArray<[string, object | undefined, string]>)(
    "is not started when its login %s",
    async ([, more, word], { world }) => {
      const { planId } = await world.planned();
      world.set("claude-says", more === undefined ? "" : JSON.stringify({ ...OK, ...more }));
      world.set("claude-code", "1");
      const ended = await world.cloud("start", planId);
      expect(ended.code).toBe(1);
      expect(ended.err).toContain(word);
      expect(world.lines("started")).toEqual([]);
      expect(existsSync(world.at("m/home/claude-login.json"))).toBe(false);
      expect(world.accept("state", planId)).toMatchObject({ state: { status: "planned" } });
    },
  );

  test("is not started without a login, and claude is not asked", async ({ world }) => {
    const { planId } = await world.planned();
    const token = world.at("token");
    world.set("elsewhere", TOKEN);
    for (const make of [
      () => world.set("token"),
      () => world.unset("token"),
      () => symlinkSync(world.at("elsewhere"), token),
    ]) {
      make();
      expect((await world.cloud("start", planId)).err).toContain("のログインが切れています");
    }
    expect(world.questions()).toEqual([]);
  });

  test("is not started on the word of a claude that was killed", async ({ world }) => {
    const { planId } = await world.planned();
    const claude = readFileSync(world.at("claude"), "utf8");
    world.set(
      "claude",
      claude.replace(/^exit "\$\(cat.*$/m, () => "kill -KILL $$"),
    );
    for (const status of [undefined, 401, 429]) {
      world.set("claude-says", JSON.stringify({ ...OK, api_error_status: status }));
      expect((await world.cloud("start", planId)).err).toContain("確かめられませんでした");
    }
    expect(existsSync(world.at("m/home/claude-login.json"))).toBe(false);
  });

  test("is not started when claude does not come to an end in time", async ({ world }) => {
    const claude = readFileSync(world.at("claude"), "utf8");
    world.set("claude", claude.replace(/^exit "\$\(cat.*$/m, "exec sleep 60"));
    const machine = { claude: world.at("claude"), tokenFile: world.at("token") };
    const began = Date.now();
    const why = await Effect.runPromise(
      Effect.flip(checkLogin(world.at("m/home"), machine, 2_000)),
    );
    expect(why.userMessage).toContain("確かめられませんでした");
    expect(Date.now() - began).toBeLessThan(20_000);
    expect(existsSync(world.at("m/home/claude-login.json"))).toBe(false);
  });

  test("is started when the quota is used up: that its login is good is known by that", async ({
    world,
  }) => {
    const { planId } = await world.planned();
    world.set("claude-says", JSON.stringify({ ...OK, is_error: true, api_error_status: 429 }));
    world.set("claude-code", "1");
    world.set("systemd-fails");
    expect((await world.cloud("start", planId)).err).toContain("systemd");
  });

  test.skipIf(process.platform === "linux")(
    "whose login ends on the way says how to log in, and the next one tries it first",
    async ({ world }) => {
      const { planId } = await world.planned();
      const ended = await world.cloud("start", planId);
      expect(ended.code, ended.err).toBe(1);
      expect(ended.out, ended.err).toContain("scripts/cloud/login.sh");
      expect(existsSync(world.at("m/home/claude-login.json"))).toBe(false);
    },
  );

  test("does not keep the others waiting while it is made, and the machine is not deleted under it", async ({
    world,
  }) => {
    const first = await world.planned();
    await world.tests([{ id: "slow", command: ["node", "-e", "setTimeout(() => {}, 3_000)"] }]);
    const making = world.plan({ ...ASKED, flow: "implement" });
    let ended = false;
    void making.finally(() => (ended = true));
    // What makes the plan stands still from before it is made, for as long as the others ask.
    let [second, maker] = ["", 0];
    while (maker === 0) {
      if (ended) expect((await making).err).toBe("it was made before it was seen");
      await sleep(20);
      second = readdirSync(world.at("m/cloud")).find((name) => name !== first.planId) ?? "";
      if (second !== "") maker = processWith(`--plan-id ${second} `);
    }
    process.kill(maker, "SIGSTOP");
    try {
      expect(world.accept("state", first.planId)).toMatchObject({ state: { status: "planned" } });
      expect(JSON.stringify(world.accept("left"))).toContain(second);
      expect(world.accept("retire", "d-0123456789ab")).toEqual({ refused: "busy" });
      // All of that was while it was being made.
      expect(existsSync(world.at("m/home/plans", second, "plan.json"))).toBe(false);
    } finally {
      process.kill(maker, "SIGCONT");
    }
    const made = await making;
    expect(made, made.err).toMatchObject({ code: 0 });
    // Who reviews instead of the standard ones is not left unsaid.
    const { summary } = JSON.parse(made.out) as { readonly summary: string };
    expect(summary).toMatch(/標準の .* が使えないため、Claude を使います（[^）]*審査[^）]*）/);
  });
});
