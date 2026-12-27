import { Cause, Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { textsOf, whereFound, whereSearched } from "../../../src/sandbox/ai/secret-places.ts";
import { scanSealed } from "../../../src/sandbox/claude/secret-scan.ts";

/* Where the secret is that a submission was refused for, in words that never hold one. */

const KEY = `ghp_${"a1B2".repeat(9)}`;
/** Of a form gitleaks alone knows here. */
const OTHER = "OTHER-0123456789";
const searched: Array<number> = [];
const finds = (texts: Iterable<Uint8Array>) =>
  Effect.sync(() => {
    const all = [...texts].map((text) => Buffer.from(text).toString("latin1"));
    searched.push(all.length);
    return all.some((text) => text.includes(OTHER));
  });
const broken = () => Effect.fail({ message: `no search of ${OTHER}` });

type Files = Readonly<Record<string, string>>;
const listed = (files: Files) =>
  Object.entries(files).map(([path, content]) => ({ path, content }));
const ours = (files: Files, submission: unknown = {}, search: typeof finds = finds) =>
  Effect.runPromise(
    whereFound(
      scanSealed({
        files: listed(files),
        changedPaths: Object.keys(files),
        protectedPaths: ["**"],
        knownSecrets: ["known-to-us-0123456789"],
        submission,
      }),
      search,
      ["known-to-us-0123456789"],
    ),
  );
const gitleaks = (files: Files, submission: unknown = {}, search: typeof finds = finds) =>
  Effect.runPromise(
    whereSearched(textsOf(listed(files), Object.keys(files), submission), search, []),
  );
const UNKNOWN = "秘密らしいものが見つかりました。場所は分かりません";

describe("where a secret was found", () => {
  it("is each file with its line and rule, once for a rule", async () => {
    const files = {
      "src/a.ts": `\n\nx ${KEY}\n${KEY}`,
      "b c.txt": "known-to-us-0123456789",
      "d.ts": "plain",
    };
    expect(await ours(files)).toBe(
      '秘密らしいもの 2 件: src/a.ts:3（github-token）、"b c.txt":1（known-secret）',
    );
  });

  it("names five, and how many more there are", async () => {
    const files = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`f${i}`, KEY]));
    const said = await ours(files);
    expect(said).toMatch(
      /^秘密らしいもの 7 件: f0:1（github-token）、.*f4:1（github-token）、ほか 2 件$/,
    );
  });

  it("is not the name that holds one, whoever knows it for one", async () => {
    for (const name of [
      KEY,
      OTHER,
      ...["\u200b", "\u001b[31m", "\u001b[0m\u200b"].map(
        (hiding) => `${OTHER.slice(0, 5)}${hiding}${OTHER.slice(5)}`,
      ),
    ]) {
      const said = await ours({ [`src/${name}.ts`]: KEY });
      expect(said).toContain("（名前を出せないファイル）:1（github-token）");
      expect(said).not.toMatch(/ghp_|OTHER/);
    }
    expect(await ours({ [`${KEY}.ts`]: "" })).toBe(
      "秘密らしいもの 1 件: ファイル名（github-token）",
    );
    expect(await ours({}, { answer: KEY })).toBe("秘密らしいもの 1 件: 報告の文章（github-token）");
  });

  it("is one short line with nothing hidden, whatever the name", async () => {
    const said = await ours({ [`${"d/".repeat(200)}a\n\u202eb\u0007.ts`]: KEY });
    expect(said).toMatch(/"….*a\\n\\u202eb\\u0007\.ts":1/);
    expect(said).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(said.length).toBeLessThan(150);
  });

  it("names all it can within what the log keeps, and always how many it does not", async () => {
    const files = (count: number, name: string) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`${name}${i}`, KEY]));
    expect(await ours(files(5, "f"))).not.toContain("ほか");
    expect(await ours(files(6, "f"))).toMatch(/f4:1（github-token）、ほか 1 件$/);
    for (const name of ["\u0007".repeat(300), "\u{e0020}".repeat(80), "\u0007".repeat(30)]) {
      const said = await ours(files(7, name));
      expect(said.length).toBeLessThanOrEqual(500);
      expect(said).toMatch(/^秘密らしいもの 7 件: "….*\d":1（github-token）、ほか 2 件$/);
      expect(said).not.toMatch(/\\u[0-9a-f]{0,3}(?![0-9a-f])/);
    }
    // One name with every rule there is leaves no room for four more like it.
    const all = [KEY, `AKIA${"A".repeat(16)}`, `AIza${"a".repeat(35)}`, `sk-${"a".repeat(40)}`];
    const text = [...all, "-----BEGIN PRIVATE KEY-----", `xoxb-${"1".repeat(20)}`].join("\n");
    const many = Object.fromEntries(
      Array.from({ length: 7 }, (_, i) => [`${"d".repeat(70)}${i}`, text]),
    );
    const said = await ours(many);
    expect(said.length).toBeLessThanOrEqual(500);
    const [, more] = /、ほか (\d) 件$/.exec(said)!;
    expect(said.split("private-key")).toHaveLength(7 - Number(more) + 1);
    expect(Number(more)).toBeGreaterThan(2);
    // Each a character longer than the one before, until the last is told of no more.
    const some = all.slice(0, 3).join("\n");
    const lengths: Array<number> = [];
    for (let extra = 0; extra < 60 * 5; extra += 1) {
      const names = [0, 1, 2, 3, 4].map(
        (i) => `${i}${"d".repeat(Math.min(59, Math.max(0, extra - 59 * i)))}`,
      );
      const words = await ours(Object.fromEntries(names.map((name) => [name, some])));
      if (words.includes("ほか")) break;
      lengths.push(words.length);
    }
    expect(lengths.at(-1)).toBe(480);
  });

  it("is a name whole up to 60 characters, and its end alone from there on", async () => {
    expect(await ours({ ["a".repeat(60)]: KEY })).toContain(` ${"a".repeat(60)}:1`);
    expect(await ours({ [`b${"a".repeat(60)}`]: KEY })).toMatch(/ "?…a{55,59}"?:1/);
  });

  it("is looked for part by part where gitleaks found it", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 64 }, (_, i) => [`f${i}`, i === 9 || i === 40 ? OTHER : ""]),
    );
    searched.length = 0;
    expect(await gitleaks(files)).toBe("秘密らしいもの 2 件: f9（gitleaks）、f40（gitleaks）");
    expect(searched.length).toBeLessThan(30);
    expect(await gitleaks({ [OTHER]: "", a: "" })).toBe(
      "秘密らしいもの 1 件: ファイル名（gitleaks）",
    );
    expect(await gitleaks({ [OTHER]: OTHER })).toBe(
      "秘密らしいもの 2 件: （名前を出せないファイル）（gitleaks）、ファイル名（gitleaks）",
    );
    expect(await gitleaks({ a: "" }, { answer: OTHER })).toBe(
      "秘密らしいもの 1 件: 報告の文章（gitleaks）",
    );
  });

  it("is not known where the search fails, or finds it in no part", async () => {
    expect(await gitleaks({ a: OTHER }, {}, broken as never)).toBe(UNKNOWN);
    expect(await ours({ a: KEY }, {}, broken as never)).toBe(UNKNOWN);
    expect(await gitleaks({ a: "", b: "" })).toBe(UNKNOWN);
    expect(await ours({ a: KEY }, {}, (() => Effect.die("broken")) as never)).toBe(UNKNOWN);
  });

  it("is not told of a search that was cancelled", async () => {
    const words = whereSearched(
      [{ path: "a", bytes: () => Buffer.from("") }],
      () => Effect.interrupt,
      [],
    );
    const exit = await Effect.runPromiseExit(words);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  });
});
