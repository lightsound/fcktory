import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { macSeatbeltDriver } from "../../../src/sandbox/mac/driver.ts";
import { MAC_RECORDS_DIR } from "../../../src/sandbox/mac/own-dirs.ts";
import { SandboxDriver } from "../../../src/sandbox/types.ts";

/*
 * What a sweep deletes when its records directory is, by mistake, a directory of the user's
 * (#32: with an empty name it was the HOME). The directory here is always a temporary one.
 */

vi.mock("../../../src/sandbox/mac/own-dirs.ts", async (original) => ({
  ...(await original<typeof import("../../../src/sandbox/mac/own-dirs.ts")>()),
  MAC_RECORDS_DIR: mkdtempSync(join(realpathSync(tmpdir()), "sweep-records-")),
}));

/** Nothing below may run, not even the cleaning, unless the directory is the temporary one. */
const assertReplaced = () => {
  expect(dirname(MAC_RECORDS_DIR)).toBe(realpathSync(tmpdir()));
  expect(MAC_RECORDS_DIR).toMatch(/\/sweep-records-[A-Za-z0-9]{6}$/);
  for (const home of [homedir(), userInfo().homedir]) {
    expect([home, join(home, ".fcktory-boxes")]).not.toContain(MAC_RECORDS_DIR);
  }
};

beforeAll(assertReplaced);
afterAll(() => {
  assertReplaced();
  rmSync(MAC_RECORDS_DIR, { recursive: true, force: true });
});

const put = (name: string, text: string, ageMs: number) => {
  const file = join(MAC_RECORDS_DIR, name);
  const at = new Date(Date.now() - ageMs);
  writeFileSync(file, text, { flag: "wx" });
  utimesSync(file, at, at);
};

const HOUR = 3_600_000;

it("deletes the factory's own files only, whatever else lies beside them", async () => {
  assertReplaced();
  expect(readdirSync(MAC_RECORDS_DIR)).toEqual([]);

  const users = {
    ".zshrc": "export A=1\n",
    ".claude.json": "{}",
    ".claude.json.backup": "{}",
    "key.pem": "not a key\n",
    "notes.json": '{"note":1}',
    "package-lock.json": '{"lockfileVersion":3}',
  };
  for (const [name, text] of Object.entries(users)) put(name, text, 48 * HOUR);
  for (const dir of ["project", ".config"]) {
    mkdirSync(join(MAC_RECORDS_DIR, dir));
    put(join(dir, "inside.txt"), "kept\n", 48 * HOUR);
    const old = new Date(Date.now() - 48 * HOUR);
    utimesSync(join(MAC_RECORDS_DIR, dir), old, old);
  }

  const broken = "0123456789abcdef-broken.json";
  const oldPartial = ".0123456789abcdef-old.json.0123456789ab";
  const newPartial = ".0123456789abcdef-new.json.0123456789ab";
  put(broken, "{", 0);
  put(oldPartial, "{", HOUR + 60_000);
  put(newPartial, "{", HOUR - 60_000);
  // A readable record is reclaimed under any name. No process has this pid.
  const stale = "stale-box.json";
  put(stale, JSON.stringify({ id: "stale-box", pid: 2_147_483_646, started: "never" }), 0);

  const reclaimed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const driver = yield* SandboxDriver;
        return yield* driver.sweep(Effect.succeed([]));
      }).pipe(Effect.provide(macSeatbeltDriver())),
    ),
  );

  expect(readdirSync(MAC_RECORDS_DIR).toSorted()).toEqual(
    [...Object.keys(users), "project", ".config", newPartial].toSorted(),
  );
  for (const [name, text] of Object.entries(users)) {
    expect(readFileSync(join(MAC_RECORDS_DIR, name), "utf8")).toBe(text);
  }
  for (const dir of ["project", ".config"]) {
    expect(existsSync(join(MAC_RECORDS_DIR, dir, "inside.txt"))).toBe(true);
  }
  expect(reclaimed).toEqual(["stale-box"]);
});
