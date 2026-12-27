import { describe, expect, it } from "vitest";
import { dependencyLines } from "../../src/surface/dependencies.ts";
import { sayText } from "../../src/surface/held.ts";
import type { DependencyNews } from "../../src/tools/deps/plan.ts";

/* What an owner reads of a run's dependencies (docs/design/deps-store.md §15). */

const at = { path: "package.json", field: "dependencies" } as const;
const lines = (news: DependencyNews) => dependencyLines(news).join("\n");

describe("dependencyLines", () => {
  it("says what was asked for first, with versions and days, and counts the rest", () => {
    const published = (version: string) => ({ [version]: "2026-11-02T01:02:03.000Z" });
    const text = lines({
      kind: "changed",
      changes: {
        asked: [
          { ...at, name: "zod", to: "^4.0.0" },
          { ...at, name: "hono", from: "^4.1.0", to: "^4.9.0" },
          { ...at, name: "left-pad", from: "1.3.0" },
          { ...at, path: "packages/a/package.json", name: "ms", from: "^2.0.0", to: "^2.1.0" },
          { ...at, name: "alias", package: "real", from: "npm:real@1.0.0" },
        ],
        packages: [
          { name: "hono", kind: "changed", from: ["4.1.0"], to: ["4.9.2"], published: {} },
          { name: "left-pad", kind: "removed", from: ["1.3.0"], published: {} },
          { name: "ms", kind: "kept", from: ["2.1.3"], to: ["2.1.3"], published: {} },
          { name: "real", kind: "removed", from: ["1.0.0"], published: {} },
          { name: "zod", kind: "added", to: ["4.1.2"], published: published("4.1.2") },
          ...["a", "b", "c", "d", "e", "f", "g"].map((name) => ({
            name,
            kind: "added" as const,
            to: ["1.0.0"],
            published: published("1.0.0"),
          })),
        ],
      },
    });
    expect(text).toMatch(/足した: zod 4\.1\.2（2026-11-02 公開）.*"\^4\.0\.0"/);
    expect(text).toMatch(/版が変わった: hono 4\.1\.0 → 4\.9\.2（公開日は不明）/);
    expect(text).toMatch(/消した: left-pad 1\.3\.0/);
    expect(text).toMatch(/宣言だけが変わった: ms 2\.1\.3.*packages\/a\/package\.json/);
    expect(text).toMatch(/消した: real 1\.0\.0/);
    expect(text).toMatch(/7 件.*足した 7.*a 1\.0\.0.*ほか 2 件/);
    expect(text.indexOf("zod")).toBeLessThan(text.indexOf("7 件"));
  });

  it("says of a declaration that installs nothing that it is one", () => {
    const asked = [{ ...at, field: "peerDependencies" as const, name: "react", to: ">=19" }];
    expect(lines({ kind: "changed", changes: { asked, packages: [] } })).toMatch(
      /宣言だけが変わった: react/,
    );
  });

  it("says where a line of a catalog is used, since it changes all of them", () => {
    const line = { path: "package.json", field: "catalog", from: "1", to: "2" } as const;
    const text = lines({
      kind: "changed",
      changes: {
        asked: [
          { ...line, name: "react", usedBy: ["a/package.json", "b/package.json", "overrides"] },
          { ...line, name: "idle", usedBy: [] },
          {
            ...line,
            field: "catalogs.u\u202Ei",
            name: "zod",
            usedBy: ["a", "b", "c", "d", "e", "f", "g", "overrides"],
          },
        ],
        packages: [
          { name: "react", kind: "changed", from: ["1.0.0"], to: ["2.0.0"], published: {} },
        ],
      },
    });
    expect(text).toContain(
      '版が変わった: react 1.0.0 → 2.0.0（公開日は不明） — catalog: "1" → "2"（使う所 3 か所: overrides、a/package.json、b/package.json）',
    );
    expect(text).toContain('宣言だけが変わった: idle — catalog: "1" → "2"（どこも使っていない）');
    expect(text).toContain("（使う所 8 か所: overrides、a、b、c、d、ほか 3 か所）");
    expect(text).not.toContain("\u202E");
  });

  it("does not call a version that changed somewhere unchanged (#54, Sol B2)", () => {
    const of = { from: ["3.0.0", "3.0.1"], to: ["3.0.0", "3.0.1"], published: {} };
    const place = (path: string) => ({ path, from: "odd@3.0.0", to: "odd@3.0.1" });
    const asked = [{ ...at, name: "odd", from: "3.0.0", to: "3.0.1" }];
    const told = (one: object) =>
      lines({
        kind: "changed",
        changes: { asked, packages: [{ name: "odd", ...of, ...one } as never] },
      });
    const moved = told({ kind: "moved", places: [place("a/package.json")] });
    expect(moved).toContain("使う版が変わった: odd（a/package.json で odd@3.0.0 → odd@3.0.1）");
    expect(moved).not.toMatch(/のまま|宣言だけ/);
    const many = ["a", "b", "c", "d", "e", "f"].map(place);
    expect(told({ kind: "moved", places: many })).toContain(
      "e で odd@3.0.0 → odd@3.0.1、ほか 1 か所）",
    );
    expect(told({ kind: "moved", places: [] })).toContain("odd（ほかのパッケージが使う版）");
    expect(told({ kind: "changed", places: [place("a")] })).toContain(
      "odd 3.0.0, 3.0.1 → 3.0.0, 3.0.1（公開日は不明）（a で odd@3.0.0 → odd@3.0.1）",
    );
    // Of several, no more is said than that they are there.
    const kept = told({ kind: "kept" });
    expect(kept).toContain("入っている版は同じ: odd 3.0.0, 3.0.1 — ");
    expect(kept).not.toMatch(/のまま|宣言だけ/);
    const rest = lines({
      kind: "changed",
      changes: { asked: [], packages: [{ name: "odd", kind: "moved", ...of, places: [] }] },
    });
    expect(rest).toContain("1 件（使う版が変わった 1）");
  });

  it("says nothing of no change, and that it could not tell where it could not", () => {
    expect(dependencyLines({ kind: "none" })).toEqual([]);
    expect(lines({ kind: "unknown" })).toContain("確かめられませんでした");
  });

  it("says why a change could not be installed, the usual reasons in Japanese", () => {
    const text = lines({
      kind: "unsettled",
      reasons: [
        "zodd is not in the public npm registry",
        "no published version matches zod@^99.0.0",
        "every version that matches zod@^4.9.0 was published less than 24 hours ago, which is too new to install: ask for an older one",
        "package.json: overrides changed",
      ],
    });
    expect(text).toContain("入れられませんでした");
    expect(text).toContain("zodd は npm の公開レジストリにありません");
    expect(text).toContain("zod@^99.0.0 に合う公開済みの版がありません");
    expect(text).toMatch(/zod@\^4\.9\.0 .*24 時間/);
    expect(text).toContain("package.json: overrides changed");
  });

  it("shows no hidden character of a name or a range an AI wrote", () => {
    const asked = [{ ...at, name: "a\u202Eb", to: "1\u001b[2J\n2" }];
    const text = lines({
      kind: "changed",
      changes: {
        asked,
        packages: [{ name: "a\u202Eb", kind: "added", to: ["1\u0007"], published: {} }],
      },
    });
    for (const hidden of ["\u202E", "\u001b", "\u0007"]) expect(text).not.toContain(hidden);
    expect(lines({ kind: "unsettled", reasons: ["x\u001b[2J"] })).not.toContain("\u001b");
  });

  it("is what `fcktory run` says at its end", () => {
    const news = { kind: "unsettled", reasons: ["no published version matches zod@^99"] };
    const text = sayText({ event: "run.dependencies", runId: "r", news });
    expect(text).toContain("入れられませんでした");
    expect(text).toContain("zod@^99");
  });
});
