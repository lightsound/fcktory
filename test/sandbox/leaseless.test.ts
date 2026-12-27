import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { controllerGeneration } from "../../src/sandbox/generation.ts";
import { livingGenerations, withoutLease } from "../../src/sandbox/leaseless.ts";

const [a, b, c] = ["a", "b", "c"].map(controllerGeneration) as [string, string, string];
const mine = `fck-leaseless-${userInfo().uid}`;

const bases: Array<string> = [];
const newBase = () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "fck-ll-")));
  bases.push(base);
  return base;
};
afterEach(() => {
  for (const base of bases.splice(0)) {
    for (const name of readdirSync(base)) chmodSync(join(base, name), 0o700);
    rmSync(base, { recursive: true, force: true });
  }
});

const living = (base: string, ...leased: ReadonlyArray<string>) =>
  Effect.map(livingGenerations(base, Effect.succeed(leased)), (found) => [...found]);

describe("controllers without a lease (#55)", () => {
  it("live beside those with one, in their own place, until their scope closes", async () => {
    const [here, elsewhere] = [newBase(), newBase()];
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const during = yield* Effect.scoped(
          Effect.andThen(
            withoutLease(here, a),
            Effect.all([living(here, "b"), living(elsewhere, "b")]),
          ),
        );
        return [...during, yield* living(here, "b")];
      }),
    );
    expect(seen).toEqual([[b, a], [b], [b]]);
  });

  it("do not count once their process ended, or its pid is another user's", async () => {
    const base = newBase();
    const dead = execFileSync("/bin/sh", ["-c", "echo $$"], { encoding: "utf8" }).trim();
    // Process 1 is root's, whom no factory runs as: there is no asking it anything.
    expect(() => process.kill(1, 0)).toThrow(/EPERM/);
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* withoutLease(base, a);
          writeFileSync(join(base, mine, `${dead}.${b}`), "");
          writeFileSync(join(base, mine, `1.${c}`), "");
          return yield* living(base);
        }),
      ),
    );
    expect(seen).toEqual([a]);
    expect(readdirSync(join(base, mine))).toEqual([]);
  });

  it("are not stopped by another user's, who came first", async () => {
    const base = newBase();
    for (const name of ["fck-leaseless", `fck-leaseless-${userInfo().uid + 1}`])
      mkdirSync(join(base, name), { mode: 0o000 });
    const seen = await Effect.runPromise(
      Effect.scoped(Effect.andThen(withoutLease(base, a), living(base))),
    );
    expect(seen).toEqual([a]);
  });

  it("say why where they cannot say so, and nobody is judged where that cannot be read", async () => {
    const base = newBase();
    writeFileSync(join(base, mine), "");
    const said = await Effect.runPromise(
      Effect.flip(Effect.scoped(withoutLease(base, a))) as Effect.Effect<unknown>,
    );
    expect(said).toMatchObject({ _tag: "SandboxError", kind: "LaunchFailed" });
    await expect(Effect.runPromise(living(base))).rejects.toThrow(/ENOTDIR/);
  });
});
