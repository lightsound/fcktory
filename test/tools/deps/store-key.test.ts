import { describe, expect, it } from "vitest";
import {
  depsKeyOf,
  installDigestOf,
  type InstallFacts,
} from "../../../src/tools/deps/store-key.ts";

/* The name of a lockfile's own store, and what a proof says of how it was installed (§12-8). */

const FACTS: InstallFacts = {
  manager: "bun",
  version: "1.4.4",
  sha256: "a".repeat(64),
  platform: "darwin",
  arch: "arm64",
};
const LOCK = Buffer.from('{"lockfileVersion": 3}');
const variants: ReadonlyArray<InstallFacts> = [
  { ...FACTS, manager: "pnpm" },
  { ...FACTS, version: "1.4.5" },
  { ...FACTS, sha256: "b".repeat(64) },
  { ...FACTS, platform: "linux" },
  { ...FACTS, arch: "x64" },
];

describe("depsKeyOf", () => {
  it("is a plain name of the manager and a hash, the same for the same", () => {
    expect(depsKeyOf(FACTS, LOCK)).toMatch(/^bun-[0-9a-f]{64}$/);
    expect(depsKeyOf({ ...FACTS }, Buffer.from(LOCK))).toBe(depsKeyOf(FACTS, LOCK));
  });

  it("is another for another lockfile, manager, version, binary, system or arch, and without peers", () => {
    const keys = [
      depsKeyOf(FACTS, LOCK),
      depsKeyOf(FACTS, Buffer.from('{"lockfileVersion": 3} ')),
      depsKeyOf(FACTS, LOCK, true),
      ...variants.map((facts) => depsKeyOf(facts, LOCK)),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("installDigestOf", () => {
  it("names the rules in sight and changes with each fact, and is no lockfile's digest", () => {
    expect(installDigestOf(FACTS)).toMatch(/^install-[0-9a-f]{64}\+deps-4$/);
    const digests = [FACTS, ...variants].map((facts) => installDigestOf(facts));
    expect(new Set(digests).size).toBe(digests.length);
  });

  it("changes with what runs after the install, and is as it was without any", () => {
    const digests = [[], [["bun", "a.ts"]], [["bun", "a.ts", "b"]], [["bun"], ["a.ts"]]].map(
      (after) => installDigestOf(FACTS, after),
    );
    expect(digests[0]).toBe(installDigestOf(FACTS));
    // As it was before there was any: no proof made until then is lost.
    expect(digests[0]).toBe(
      "install-e5bd9249c2513bbb92c6849e7bb3763c5e9ba1e6dfb895666de4199d34816d75+deps-4",
    );
    expect(new Set(digests).size).toBe(digests.length);
  });
});
