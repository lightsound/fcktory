import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { ask, emptyHome, hasLogin, renewHome } from "../../../src/sandbox/ai/home.ts";
import { localHomeFs } from "../../../src/sandbox/claude/ephemeral-home.ts";

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const LAYOUT = { mark: ".mark", login: ".a/b/token", besides: [".a/b/token-session"] };

const setUp = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-home-")));
  roots.push(root);
  const at = (...path: ReadonlyArray<string>) => join(root, ...path);
  mkdirSync(at("home", ".a", "b"), { recursive: true });
  writeFileSync(at("home", ".mark"), "");
  writeFileSync(at("home", ".a", "b", "token"), "stand-in");
  const probe = (argv: ReadonlyArray<string>) => ask(argv, 5000);
  const lasting = { fs: localHomeFs, home: at("home"), layout: LAYOUT, probe };
  const has = async () => (await Effect.runPromise(probe(hasLogin(at("home"), LAYOUT)))).code === 0;
  return { at, lasting, has };
};

describe("a lasting HOME whose login is in folders of its own", () => {
  it("is emptied at every level of all but the login, the mark and the files besides", async () => {
    const { at, lasting } = setUp();
    writeFileSync(at("home", ".a", "b", "token-session"), "");
    writeFileSync(at("home", "planted"), "x");
    mkdirSync(at("home", ".a", "config", "agents"), { recursive: true });
    writeFileSync(at("home", ".a", "b", "settings.json"), "x");
    await Effect.runPromise(emptyHome(lasting));
    expect(readdirSync(at("home"), { recursive: true }).map(String).toSorted()).toEqual([
      ".a",
      ".a/b",
      ".a/b/token",
      ".a/b/token-session",
      ".mark",
    ]);
  });

  it("gets the factory's files, and loses those of the run alone when it ends", async () => {
    const { at, lasting } = setUp();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* renewHome(lasting, [
            { path: ".a/c/lasting", content: "1" },
            { path: "run", content: "2", thisRun: true },
          ]);
          expect(readFileSync(at("home", "run"), "utf8")).toBe("2");
        }),
      ),
    );
    expect(existsSync(at("home", "run"))).toBe(false);
    expect(readFileSync(at("home", ".a", "c", "lasting"), "utf8")).toBe("1");
  });

  it.each([".a", ".a/b"])(
    "is neither used nor emptied when a box put a symlink in the place of %s",
    async (folder) => {
      const { at, lasting, has } = setUp();
      expect(await has()).toBe(true);
      renameSync(at("home", folder), at("mine"));
      writeFileSync(at("mine", "precious"), "x");
      symlinkSync(at("mine"), at("home", folder));
      expect(await has()).toBe(false);
      expect(await Effect.runPromise(Effect.flip(emptyHome(lasting)))).toMatchObject({
        kind: "LaunchFailed",
      });
      expect(existsSync(at("mine", "precious"))).toBe(true);
    },
  );

  it("has no login when the file besides it is a symlink or a folder; it may be missing", async () => {
    const { at, has } = setUp();
    const session = at("home", ".a", "b", "token-session");
    expect(await has()).toBe(true);
    symlinkSync(at("nowhere"), session);
    expect(await has()).toBe(false);
    rmSync(session);
    mkdirSync(session);
    expect(await has()).toBe(false);
  });

  it("is not emptied without the factory's mark", async () => {
    const { at, lasting } = setUp();
    rmSync(at("home", ".mark"));
    writeFileSync(at("home", "precious"), "x");
    await Effect.runPromise(Effect.flip(emptyHome(lasting)));
    expect(existsSync(at("home", "precious"))).toBe(true);
  });
});
