import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isSymlink, kindOf } from "../../src/sandbox/look.ts";

describe("looking at a host path", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fck-look-"));
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "d", "f"), "");
    symlinkSync("d", join(dir, "l"));
    symlinkSync("nowhere", join(dir, "dangling"));
  });
  afterEach(() => {
    chmodSync(join(dir, "d"), 0o700);
    rmSync(dir, { recursive: true });
  });

  it("tells folders, files and links apart, a link not followed", () => {
    const kinds = ["d", "d/f", "l", "dangling"].map((path) => kindOf(join(dir, path)));
    expect(kinds).toEqual(["dir", "file", "file", "file"]);
    expect(["d", "d/f", "l"].map((path) => isSymlink(join(dir, path)))).toEqual([
      false,
      false,
      true,
    ]);
  });

  it("finds nothing where nothing is, below a file too", () => {
    expect(kindOf(join(dir, "none/deeper"))).toBeUndefined();
    expect(kindOf(join(dir, "d/f/below"))).toBeUndefined();
    expect(isSymlink(join(dir, "none"))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("throws where it cannot look", () => {
    chmodSync(join(dir, "d"), 0o000);
    expect(() => kindOf(join(dir, "d/f"))).toThrow(/EACCES/);
    expect(() => isSymlink(join(dir, "d/f"))).toThrow(/EACCES/);
  });
});
