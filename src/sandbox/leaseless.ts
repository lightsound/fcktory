import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { controllerGeneration } from "./generation.ts";
import { SandboxError } from "./types.ts";

/*
 * A run's sweep reclaims every box whose controller holds no lease in its store. What tries a test
 * out before there is a run (`fcktory do plan`) has none, and its driver (`leaseless`) says that it
 * lives: else a run that goes on meanwhile would kill its boxes. Only a driver writes and reads
 * this, in `base`, the place that its sweep covers: an empty file `<pid>.<generation>` each, in a
 * folder of the user's own.
 */

const dirOf = (base: string) => join(base, `fck-leaseless-${userInfo().uid}`);

/** Only this user's processes say so: a pid that is not ours to signal went to someone else. */
const isOurs = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Says that the controller of `generation` lives, until the scope closes. */
export const withoutLease = (base: string, generation: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const dir = dirOf(base);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const file = join(dir, `${process.pid}.${generation}`);
        writeFileSync(file, "", { mode: 0o600 });
        return file;
      },
      catch: (cause) =>
        new SandboxError({
          kind: "LaunchFailed",
          message: `cannot say that this controller lives: ${String(cause)}`,
        }),
    }),
    (file) => Effect.sync(() => rmSync(file, { force: true })),
  );

/** Those that said so in `base` and whose process lives. That it cannot be told is a defect. */
const leaseless = (base: string): ReadonlyArray<string> => {
  const dir = dirOf(base);
  const names = (() => {
    try {
      return readdirSync(dir);
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return [];
      throw error;
    }
  })();
  return names.flatMap((name) => {
    const [, pid, generation] = /^([1-9]\d*)\.([0-9a-f]{16})$/.exec(name) ?? [];
    if (generation === undefined) return [];
    if (isOurs(Number(pid))) return [generation];
    rmSync(join(dir, name), { force: true });
    return [];
  });
};

/** Whose boxes no sweep may take: those with a lease in its store, and those without any. */
export const livingGenerations = (
  base: string,
  liveControllers: Effect.Effect<ReadonlyArray<string>>,
): Effect.Effect<ReadonlySet<string>> =>
  Effect.map(
    liveControllers,
    (leased) => new Set([...leased.map(controllerGeneration), ...leaseless(base)]),
  );
