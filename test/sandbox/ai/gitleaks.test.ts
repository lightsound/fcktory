import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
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
import { Effect, Fiber, Result } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureGitleaks, gitleaksFinds } from "../../../src/sandbox/ai/gitleaks.ts";

/*
 * gitleaks as fcktory starts and installs it (#34), over a stand-in for the binary and for the
 * release. The real one is gitleaks.it.test.ts.
 */

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "fck-gl-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const text = (words: string) => Buffer.from(words);

/** A stand-in for the binary: `code` runs in Node, `input` being all of its stdin. */
const standIn = (code: string, reads = true) => {
  const file = join(root, "gitleaks");
  const body = reads
    ? `const all = []; process.stdin.on("data", (c) => all.push(c)).on("end", () => {
         const input = Buffer.concat(all); ${code} });`
    : code;
  writeFileSync(file, `#!${process.execPath}\nconst fs = require("node:fs");\n${body}\n`);
  chmodSync(file, 0o700);
  return file;
};

const finds = (binary: string, texts: Iterable<Uint8Array> = [text("a")], ms?: number) =>
  Effect.runPromise(Effect.result(gitleaksFinds(binary, ms)(texts)));

const whyNot = (result: Result.Result<unknown, { readonly message: string }>) =>
  Result.isFailure(result) ? result.failure.message : "succeeded";

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const eventually = async (look: () => boolean) => {
  for (let tries = 0; tries < 500 && !look(); tries += 1)
    await new Promise((resolve) => setTimeout(resolve, 20));
  expect(look()).toBe(true);
};

describe("gitleaksFinds", () => {
  it("tells by the exit code alone: 0 nothing, 42 a secret", async () => {
    expect(await finds(standIn("process.exit(0)"))).toEqual(Result.succeed(false));
    expect(await finds(standIn("process.exit(42)"))).toEqual(Result.succeed(true));
  });

  it("fails on any other end, and quotes nothing gitleaks said", async () => {
    const said = `console.log("SAID"); console.error("SAID");`;
    for (const [code, why] of [
      ["process.exit(1)", "1"],
      ["process.exit(43)", "43"],
      [`process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000)`, "SIGTERM"],
    ] as const) {
      const message = whyNot(await finds(standIn(`${said} ${code}`)));
      expect(message).toContain(why);
      expect(message).not.toContain("SAID");
    }
  });

  it("fails when it cannot be started", async () => {
    expect(whyNot(await finds(join(root, "none")))).toContain("gitleaks");
    writeFileSync(join(root, "plain"), "x", { mode: 0o600 });
    expect(whyNot(await finds(join(root, "plain")))).toContain("gitleaks");
    // A path Node itself refuses is thrown, not told by an event.
    expect(whyNot(await finds(join(root, "a\0b")))).toContain("could not start");
  });

  it("is given the arguments, the config and nothing else of the environment", async () => {
    const seen = join(root, "seen.json");
    const binary = standIn(
      `fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({
         args: process.argv.slice(2), env: process.env, cwd: process.cwd() }));`,
    );
    expect(await finds(binary)).toEqual(Result.succeed(false));
    const { args, env, cwd } = JSON.parse(readFileSync(seen, "utf8"));
    expect(args).toEqual([
      "stdin",
      "--no-banner",
      "--log-level",
      "error",
      "--ignore-gitleaks-allow",
      "--redact",
      "--exit-code",
      "42",
    ]);
    // macOS adds this one to every process by itself.
    delete env.__CF_USER_TEXT_ENCODING;
    expect(env).toEqual({
      GITLEAKS_CONFIG_TOML: '[extend]\nuseDefault = true\ndisabledRules = ["generic-api-key"]\n',
    });
    expect(cwd).toBe(root);
  });

  it("writes empty lines longer than any file mark first, then each text and a newline", async () => {
    const seen = join(root, "seen");
    const binary = standIn(`fs.writeFileSync(${JSON.stringify(seen)}, input);`);
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
    await finds(binary, [bytes, text(""), text("b")]);
    const input = readFileSync(seen);
    const start = input.findIndex((byte) => byte !== 0x0a);
    // An ISO 9660 image is known by five bytes at 32,769.
    expect(start).toBeGreaterThan(32_774);
    expect(input.subarray(start)).toEqual(Buffer.concat([bytes, text("\n\nb\n")]));
  });

  it("fails when not all of a large input was read, whatever the exit code", async () => {
    const large = Array.from({ length: 64 }, () => Buffer.alloc(1 << 20, "a"));
    for (const code of [0, 42]) {
      const binary = standIn(
        `fs.readSync(0, Buffer.alloc(10)); fs.closeSync(0); setTimeout(() => process.exit(${code}), 50);`,
        false,
      );
      expect(whyNot(await finds(binary, large))).toContain("did not read all");
    }
  });

  it("fails when the texts cannot be read", async () => {
    const texts = function* () {
      yield text("a");
      throw new Error("no text");
    };
    expect(whyNot(await finds(standIn("process.exit(0)"), texts()))).toContain("gitleaks");
  });

  it("is stopped when it hangs, and when nobody waits for it", async () => {
    const pidFile = join(root, "pid");
    const hangs = `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const binary = standIn(hangs, false);
    expect(whyNot(await finds(binary, [text("a")], 1500))).toContain("1500 ms");
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      await eventually(() => !isRunning(pid));
      rmSync(pidFile);
    }
    const fiber = Effect.runFork(gitleaksFinds(binary)([text("a")]));
    await eventually(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "");
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(isRunning(pid)).toBe(true);
    await Effect.runPromise(Fiber.interrupt(fiber));
    await eventually(() => !isRunning(pid));
  });
});

const PLATFORM = "linux-x64";
const BINARY = text("#!/bin/sh\nexit 0\n");

/** A release with `binary` in its archive, and the pins of `BINARY`'s. */
const release = (binary: Uint8Array = BINARY) => {
  const from = mkdtempSync(join(root, "release-"));
  writeFileSync(join(from, "gitleaks"), binary, { mode: 0o755 });
  writeFileSync(join(from, "README.md"), "read me");
  execFileSync("tar", ["-czf", join(from, "a.tar.gz"), "-C", from, "README.md", "gitleaks"]);
  const archive = readFileSync(join(from, "a.tar.gz"));
  return {
    archive,
    pins: { [PLATFORM]: { archive: sha256(archive), binary: sha256(BINARY) } },
  };
};

const TOOLS = () => join(root, "home", "tools");
const HOME = () => join(TOOLS(), "gitleaks-8.30.1");
const TARGET = () => join(HOME(), "gitleaks");

const install = (
  { archive, pins }: ReturnType<typeof release>,
  more: Parameters<typeof ensureGitleaks>[0] = {},
) => {
  const asked: Array<string> = [];
  const result = Effect.runPromise(
    Effect.result(
      ensureGitleaks({
        toolsDir: TOOLS(),
        platform: PLATFORM,
        pins,
        fetch: async (url) => {
          asked.push(url as string);
          return new Response(archive);
        },
        ...more,
      }),
    ),
  );
  return { result, asked };
};

const mode = (path: string) => statSync(path).mode & 0o777;

describe("ensureGitleaks", () => {
  it("downloads the pinned release once, and keeps the program alone", async () => {
    const good = release();
    const first = install(good);
    expect(await first.result).toEqual(Result.succeed(TARGET()));
    expect(first.asked).toEqual([
      "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz",
    ]);
    expect(readFileSync(TARGET())).toEqual(BINARY);
    expect(mode(TARGET())).toBe(0o500);
    for (const dir of [join(root, "home"), TOOLS(), HOME()]) expect(mode(dir)).toBe(0o700);
    expect(readdirSync(HOME())).toEqual(["gitleaks"]);
    const second = install(good);
    expect(await second.result).toEqual(Result.succeed(TARGET()));
    expect(second.asked).toEqual([]);
  });

  it("installs nothing of another archive, nor of another program in it", async () => {
    const good = release();
    const other = release(text("another"));
    const refused = async (wrong: ReturnType<typeof release>) => {
      const message = whyNot(await install(wrong).result);
      expect(message).toContain("SHA-256");
      expect(message).toContain("https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/");
      expect(message).toContain(TARGET());
      expect(readdirSync(HOME())).toEqual([]);
      return message;
    };
    expect(await refused({ ...good, archive: other.archive })).toContain("archive");
    // An archive that is no archive is refused by its hash, before tar reads it.
    expect(await refused({ ...good, archive: text("junk") })).toContain("archive");
    expect(await refused(other)).toContain("program");
  });

  it("replaces a changed program, one it may not run, and a symlink", async () => {
    const good = release();
    const elsewhere = join(root, "elsewhere");
    writeFileSync(elsewhere, BINARY, { mode: 0o700 });
    mkdirSync(HOME(), { recursive: true });
    for (const place of [
      () => writeFileSync(TARGET(), "changed", { mode: 0o700 }),
      () => writeFileSync(TARGET(), BINARY, { mode: 0o600 }),
      () => symlinkSync(elsewhere, TARGET()),
    ]) {
      rmSync(TARGET(), { force: true });
      place();
      const { result, asked } = install(good);
      expect(await result).toEqual(Result.succeed(TARGET()));
      expect(asked).toHaveLength(1);
      expect(lstatSync(TARGET()).isFile()).toBe(true);
      expect(readFileSync(TARGET())).toEqual(BINARY);
      expect(mode(TARGET())).toBe(0o500);
    }
    expect(mode(elsewhere)).toBe(0o700);
  });

  it("leaves one good program when two install at once", async () => {
    const good = release();
    const both = [install(good), install(good)];
    for (const { result } of both) expect(await result).toEqual(Result.succeed(TARGET()));
    expect(readFileSync(TARGET())).toEqual(BINARY);
    expect(readdirSync(HOME())).toEqual(["gitleaks"]);
  });

  it("takes a download of just the most bytes allowed", async () => {
    const good = release();
    const { result } = install(good, { maxBytes: good.archive.byteLength });
    expect(await result).toEqual(Result.succeed(TARGET()));
  });

  it("says a download cut by the time limit was late, even when its body ends as if whole", async () => {
    const { result } = install(release(), {
      timeoutMs: 100,
      fetch: async (_url, init) =>
        new Response(
          new ReadableStream({
            start: (body) => init!.signal!.addEventListener("abort", () => body.close()),
          }),
        ),
    });
    expect(whyNot(await result)).toContain("100 ms");
  });

  it("knows this machine by its system and processor", async () => {
    const { archive, pins } = release();
    const here = `${process.platform}-${process.arch}`;
    const { result, asked } = install(
      { archive, pins: { [here]: pins[PLATFORM]! } } as ReturnType<typeof release>,
      { platform: undefined },
    );
    expect(await result).toEqual(Result.succeed(TARGET()));
    expect(asked[0]).toContain(`_${here.replace("-", "_")}.tar.gz`);
  });

  it.each(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"])(
    "has a pin of its own for %s, which no other archive passes",
    async (platform) => {
      const { result, asked } = install(release(), { platform, pins: undefined });
      expect(whyNot(await result)).toMatch(/the archive's SHA-256 is \w{64}, not [0-9a-f]{64};/);
      expect(asked).toHaveLength(1);
    },
  );

  it("says why, and what to do, when the download fails, is too large or never ends", async () => {
    const good = release();
    for (const [more, why] of [
      [{ fetch: async () => new Response("no", { status: 404 }) }, "404"],
      [{ fetch: () => Promise.reject(new TypeError("fetch failed")) }, "fetch failed"],
      [{ maxBytes: 10 }, "10 bytes"],
      [
        {
          timeoutMs: 100,
          // As fetch does it: a body whose signal is aborted fails.
          fetch: async (_url: unknown, init?: RequestInit) =>
            new Response(
              new ReadableStream({
                start: (body) => {
                  const signal = init!.signal!;
                  signal.addEventListener("abort", () => body.error(signal.reason));
                },
              }),
            ),
        },
        "100 ms",
      ],
    ] as const) {
      const message = whyNot(await install(good, more).result);
      expect(message).toContain(why);
      expect(message).toContain("gitleaks_8.30.1_linux_x64.tar.gz");
      expect(message).toContain(TARGET());
      expect(readdirSync(HOME())).toEqual([]);
    }
  });

  it("refuses a machine there is no pin for, and asks for nothing", async () => {
    const { result, asked } = install(release(), { platform: "win32-x64" });
    expect(whyNot(await result)).toContain("win32-x64");
    expect(asked).toEqual([]);
  });
});
