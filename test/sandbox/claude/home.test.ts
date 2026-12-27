import { describe, expect, it } from "vitest";
import { CLAUDE_SETTINGS, homeSeed, parseOauthToken } from "../../../src/sandbox/claude/home.ts";

const TOKEN = `sk-ant-oat01-${"A".repeat(60)}_-${"b".repeat(33)}`;

describe("homeSeed", () => {
  it("is the onboarding mark and the fixed settings, and no login at all", () => {
    expect(homeSeed()).toEqual([
      { path: ".claude.json", content: JSON.stringify({ hasCompletedOnboarding: true }) },
      { path: ".claude/settings.json", content: JSON.stringify(CLAUDE_SETTINGS) },
    ]);
  });

  it("keeps the updater off and adds no hooks, plugins or MCP servers", () => {
    expect(CLAUDE_SETTINGS).toEqual({ env: { DISABLE_AUTOUPDATER: "1" } });
  });
});

describe("parseOauthToken (claude setup-token)", () => {
  it("takes a token, without the whitespace around it", () => {
    expect(parseOauthToken(`${TOKEN}\n`)).toEqual({ ok: true, token: TOKEN });
    expect(parseOauthToken(`  ${TOKEN}`)).toEqual({ ok: true, token: TOKEN });
  });

  it.each([
    ["empty", ""],
    ["not an Anthropic token", `xk-ant-oat01-${"A".repeat(90)}`],
    ["too short", "sk-ant-oat01-AAAA"],
    ["too long", `sk-ant-oat01-${"A".repeat(600)}`],
    ["whitespace inside", `sk-ant-oat01-${"A".repeat(40)} ${"A".repeat(40)}`],
    ["a newline inside", `sk-ant-oat01-${"A".repeat(40)}\n${"A".repeat(40)}`],
    ["an authorization code (with #)", `${"A".repeat(40)}#${"B".repeat(40)}`],
    ["other characters", `sk-ant-oat01-${"A".repeat(40)}=${"A".repeat(40)}`],
    ["something before the token", `x-sk-ant-oat01-${"A".repeat(90)}`],
  ])("refuses %s", (_, text) => {
    expect(parseOauthToken(text)).toEqual({ ok: false, problem: "not a claude setup-token token" });
  });

  it.each([
    [`sk-ant-${"A".repeat(20)}`, true],
    [`sk-ant-${"A".repeat(19)}`, false],
    [`sk-ant-${"A".repeat(500)}`, true],
    [`sk-ant-${"A".repeat(501)}`, false],
  ])("draws the length line at %j", (text, ok) => {
    expect(parseOauthToken(text).ok).toBe(ok);
  });
});
