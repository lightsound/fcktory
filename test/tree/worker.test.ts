import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Effect, Exit } from "effect";
import { openForReadingAs, openForReadingCommands } from "../../src/tree/worker.ts";

describe("openForReadingCommands (audit 3a-1 B5)", () => {
  it("reopens directories parent first, one at a time, then the files, never following symlinks", () => {
    const at = "/srv/fck/work/x";
    const dirs = ["-user", "fck-worker", "-type", "d"];
    const files = ["-user", "fck-worker", "!", "-type", "l"];
    expect(openForReadingCommands(at, "fck-worker")).toEqual([
      ["find", at, "-maxdepth", "0", ...dirs, "-exec", "chmod", "u+rwx,g+rwX,-t", "{}", ";"],
      ["find", at, "-mindepth", "1", ...dirs, "-execdir", "chmod", "u+rwx,g+rwX,-t", "{}", ";"],
      ["find", at, "-maxdepth", "0", ...files, "-exec", "chmod", "u+rw,g+rwX", "{}", "+"],
      ["find", at, "-mindepth", "1", ...files, "-execdir", "chmod", "u+rw,g+rwX", "{}", "+"],
    ]);
  });
});

describe("openForReadingAs on this machine (the worker is this user here)", () => {
  const me = userInfo().username;

  it("opens a tree locked three deep, and fails with find's words where there is no tree", async () => {
    const root = mkdtempSync(join(tmpdir(), "fck-open-"));
    try {
      mkdirSync(join(root, "locked/inner/deepest"), { recursive: true });
      writeFileSync(join(root, "locked/inner/deepest/x.txt"), "secret");
      for (const path of [
        "locked/inner/deepest/x.txt",
        "locked/inner/deepest",
        "locked/inner",
        "locked",
      ]) {
        chmodSync(join(root, path), 0o000);
      }
      const result = await Effect.runPromise(openForReadingAs(me, (argv) => argv)(root));
      expect(result).toBeUndefined();
      expect(readFileSync(join(root, "locked/inner/deepest/x.txt"), "utf8")).toBe("secret");
      const exit = await Effect.runPromiseExit(
        openForReadingAs(me, (argv) => argv)(join(root, "nope")),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      const error =
        Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
          ? exit.cause.reasons[0].error
          : undefined;
      expect(error?.message).toMatch(/^reopen .*nope: find: .*No such file/);
      expect(error?.message).not.toMatch(/\n$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("openForReadingLocal (review #2: a box of the same UID, the Mac)", () => {
  it("gives back what the box locked, at any depth, so a snapshot reads it", async () => {
    const { openForReadingLocal } = await import("../../src/tree/worker.ts");
    const dir = mkdtempSync(join(tmpdir(), "fck-open-"));
    try {
      mkdirSync(join(dir, "a", "b"), { recursive: true });
      writeFileSync(join(dir, "a", "b", "f.txt"), "f\n");
      writeFileSync(join(dir, "top.txt"), "t\n");
      chmodSync(join(dir, "top.txt"), 0o000);
      chmodSync(join(dir, "a", "b", "f.txt"), 0o000);
      chmodSync(join(dir, "a", "b"), 0o000);
      chmodSync(join(dir, "a"), 0o000);
      expect(Exit.isSuccess(await Effect.runPromiseExit(openForReadingLocal(dir)))).toBe(true);
      expect(readFileSync(join(dir, "a", "b", "f.txt"), "utf8")).toBe("f\n");
      expect(readFileSync(join(dir, "top.txt"), "utf8")).toBe("t\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
