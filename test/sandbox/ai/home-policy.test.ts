import { describe, expect, it } from "vitest";
import { keptFolders, staleEntries } from "../../../src/sandbox/ai/home-policy.ts";
import { CODEX_HOME } from "../../../src/sandbox/codex/policy.ts";

/** A login two folders down, with a second file beside it. */
const DEEP = { mark: ".mark", login: ".a/b/token", besides: [".a/b/token-session"] };

describe("keptFolders", () => {
  it("is every folder on the way to a kept file, once, the outer first", () => {
    expect(keptFolders(DEEP)).toEqual([".a", ".a/b"]);
    expect(keptFolders(CODEX_HOME)).toEqual([]);
  });
});

describe("staleEntries", () => {
  it("is everything but the login and the factory's mark", () => {
    const stale = (names: ReadonlyArray<string>) => staleEntries(CODEX_HOME, "", names);
    expect(
      stale(["auth.json", ".fcktory-codex-home", "config.toml", "AGENTS.md", "skills"]),
    ).toEqual(["config.toml", "AGENTS.md", "skills"]);
    expect(stale(["auth.json"])).toEqual([]);
  });

  it("keeps in each folder only what is kept there", () => {
    const names = [".mark", ".a", "b", "token", "token-session", "x"];
    expect(staleEntries(DEEP, "", names)).toEqual(["b", "token", "token-session", "x"]);
    expect(staleEntries(DEEP, ".a", names)).toEqual([".mark", ".a", "token", "token-session", "x"]);
    expect(staleEntries(DEEP, ".a/b", names)).toEqual([".mark", ".a", "b", "x"]);
  });

  it("refuses a name that would leave the HOME (a planted name with a newline reads as two)", () => {
    for (const name of ["..", ".", "", "a/b"])
      expect(staleEntries(CODEX_HOME, "", ["config.toml", name])).toBeUndefined();
  });
});
