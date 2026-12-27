import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Effect, Exit } from "effect";
import {
  localHomeFs,
  openEphemeralHome,
  workerHomeFs,
} from "../../../src/sandbox/claude/ephemeral-home.ts";
import { SandboxError } from "../../../src/sandbox/types.ts";

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    execFileSync("chmod", ["-R", "u+rwx", root]);
    rmSync(root, { recursive: true, force: true });
  }
});

const setup = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-home-")));
  roots.push(root);
  return { root, boxes: join(root, "boxes") };
};

/** Opens a HOME, lets `during` act on it, then closes the scope. */
const inHome = (boxes: string, during: (home: string) => void, id = "box-1") =>
  Effect.runPromiseExit(
    Effect.scoped(
      Effect.tap(openEphemeralHome({ fs: localHomeFs, root: boxes, id }), (home) =>
        Effect.sync(() => during(home)),
      ),
    ).pipe(Effect.timeout("10 seconds")),
  );

describe("openEphemeralHome", () => {
  it("starts from the onboarding mark and the fixed settings: no login, no earlier run", async () => {
    const { boxes } = setup();
    let seen: Record<string, unknown> = {};
    const exit = await inHome(boxes, (home) => {
      seen = {
        claudeJson: JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")),
        settings: JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8")),
        credentials: existsSync(join(home, ".claude/.credentials.json")),
        mode: statSync(join(home, ".claude.json")).mode & 0o777,
      };
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(seen).toEqual({
      claudeJson: { hasCompletedOnboarding: true },
      settings: { env: { DISABLE_AUTOUPDATER: "1" } },
      credentials: false,
      mode: 0o600,
    });
  });

  it("removes the HOME and all a run left in it, so the next run of the id starts clean", async () => {
    const { boxes } = setup();
    let path = "";
    await inHome(boxes, (home) => {
      path = home;
      mkdirSync(join(home, ".claude/projects/-work/memory"), { recursive: true });
      writeFileSync(join(home, ".claude/projects/-work/memory/MEMORY.md"), "carry me over");
      writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ hooks: { Stop: [] } }));
    });
    expect(path).toBe(join(boxes, "box-1"));
    expect(existsSync(path)).toBe(false);
    let again = { settings: "", memory: true };
    await inHome(boxes, (home) => {
      again = {
        settings: readFileSync(join(home, ".claude/settings.json"), "utf8"),
        memory: existsSync(join(home, ".claude/projects")),
      };
    });
    expect(again).toEqual({
      settings: JSON.stringify({ env: { DISABLE_AUTOUPDATER: "1" } }),
      memory: false,
    });
  });

  it.each([0o000, 0o500])(
    "removes directories the box left mode %s (audit 3a-1 B2)",
    async (mode) => {
      const { boxes } = setup();
      await inHome(boxes, (home) => {
        mkdirSync(join(home, ".claude/projects/leak/inner"), { recursive: true });
        writeFileSync(join(home, ".claude/projects/leak/inner/MEMORY.md"), "carry me over");
        chmodSync(join(home, ".claude/projects/leak/inner"), mode);
        chmodSync(join(home, ".claude/projects/leak"), mode);
        chmodSync(join(home, ".claude/projects"), 0o500);
      });
      expect(existsSync(join(boxes, "box-1"))).toBe(false);
    },
  );

  it("does not follow a symlink the box put in place of a directory", async () => {
    const { root, boxes } = setup();
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "k");
    await inHome(boxes, (home) => symlinkSync(outside, join(home, ".claude/projects")));
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("k");
  });

  it.each([
    ["a FIFO", (path: string) => execFileSync("mkfifo", [path])],
    ["a symlink to /dev/zero", (path: string) => symlinkSync("/dev/zero", path)],
  ])(
    "closes at once when the box plants %s where a login file used to be (audit 3a-1 R2-B2)",
    async (_, plant) => {
      const { boxes } = setup();
      const started = performance.now();
      const exit = await inHome(boxes, (home) => plant(join(home, ".claude/.credentials.json")));
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(existsSync(join(boxes, "box-1"))).toBe(false);
    },
  );

  it("refuses to open over a leftover HOME it cannot remove, instead of reusing it", async () => {
    const { boxes } = setup();
    mkdirSync(join(boxes, "box-1/x"), { recursive: true });
    const failing = {
      ...localHomeFs,
      remove: () =>
        Effect.fail(new SandboxError({ kind: "LaunchFailed", message: "cannot remove" })),
    };
    const exit = await Effect.runPromiseExit(
      Effect.scoped(openEphemeralHome({ fs: failing, root: boxes, id: "box-1" })),
    );
    expect(Exit.isFailure(exit)).toBe(true);
  });

  it.each(["../escape", "Box", ""])("refuses the box id %j", async (id) => {
    const { boxes } = setup();
    expect(Exit.isFailure(await inHome(boxes, () => undefined, id))).toBe(true);
  });

  it("starts clean even if a crashed run left a HOME of the same id", async () => {
    const { boxes } = setup();
    mkdirSync(join(boxes, "box-1/.claude/sessions"), { recursive: true });
    writeFileSync(join(boxes, "box-1/.claude/sessions/9.json"), "{}");
    let leftover = true;
    await inHome(boxes, (home) => (leftover = existsSync(join(home, ".claude/sessions"))));
    expect(leftover).toBe(false);
  });
});

describe("localHomeFs.write", () => {
  it("writes through a temporary name of its own, not a fixed one the box could plant (audit 3a-1 N1)", async () => {
    const { root } = setup();
    const target = join(root, "dir/file.json");
    mkdirSync(join(root, "dir"));
    mkdirSync(`${target}.tmp`);
    await Effect.runPromise(localHomeFs.write(target, "x"));
    expect(readFileSync(target, "utf8")).toBe("x");
    expect(statSync(target).mode & 0o777).toBe(0o600);
  });

  it("leaves no temporary file, with what it holds, when it cannot put it in place (M4-2c)", async () => {
    const { root } = setup();
    // A directory stands where the file goes, with a file in it: neither rename replaces it.
    const target = join(root, "dir/file.json");
    mkdirSync(join(target, "file.json", "x"), { recursive: true });
    const exit = await Effect.runPromiseExit(localHomeFs.write(target, "the capability"));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(readdirSync(join(root, "dir"))).toEqual(["file.json"]);
    // The worker's `mv` goes into a directory, and fails there when it may not be written.
    execFileSync("chmod", ["555", target]);
    const worker = await Effect.runPromiseExit(
      workerHomeFs((argv) => argv).write(target, "the capability"),
    );
    expect(Exit.isFailure(worker)).toBe(true);
    expect(readdirSync(join(root, "dir"))).toEqual(["file.json"]);
  });
});
